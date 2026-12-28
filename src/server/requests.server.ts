/**
 * Role requests (spec US9, request.*, role.end-date; data-model "Phase 3";
 * research R13). A signed-in person asks for one role on one device; an
 * admin approves it, perhaps with another role or end date, or refuses it.
 * Approval writes the role through registry.applyRole, the one role writer,
 * so the routers' version bump and the tailnet push follow as for any role
 * change.
 *
 * A newcomer (signed in, not yet let in) may ask for the device they are
 * on. Approving their request first lets them in through the auth package
 * (Authentik), outside the database transaction; the access request's status
 * makes a retry after a failure in between idempotent.
 *
 * Email goes through the injected RequestNotifier after commit, and never
 * fails an ask or a decision.
 */
import { ApiError } from "@viktorbarzin/runtime";
import { and, asc, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";

import { covers, grantsOf } from "#/lib/access";
import {
	type AdminRequestCard,
	type DeviceSummary,
	fallbackAfterApproval,
	REQUEST_TEXT_MAX,
	type RoleRequestView,
	type ThisDeviceView,
} from "#/lib/registry";
import type { Grant, Role } from "#/lib/roles";
import {
	accessRequests,
	authAccount,
	authUser,
	deviceMacs,
	knownDevices,
	people,
	type RoleRequestRow,
	roleRequests,
	wouldBlock,
} from "./db/schema.server";
import type { Db, Tx } from "./db.server";
import { wifiMetrics } from "./metrics.server";
import {
	type Actor,
	applyRole,
	deviceSummaries,
	loadDevice,
	personIn,
	publish,
} from "./registry.server";

type Conn = Db | Tx;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** An asked-for end date is at least this far ahead. */
export const MIN_END_MS = 5 * MINUTE_MS;
/** ...and at most this far. */
export const MAX_END_MS = 366 * DAY_MS;
export const MAX_REASON = REQUEST_TEXT_MAX;
/** Decided requests the admin page lists. */
const DECIDED_DAYS = 30;

/** Who is asking: a signed-in person, member or newcomer. */
export interface Asker {
	/** `sub`, or the username without one (as actorFor). */
	key: string;
	sub: string | null;
	username: string;
	member: boolean;
	admin: boolean;
	/** The writing tab's realtime client id. */
	source: string | null;
}

export interface AskInput {
	deviceId: string;
	role: Role;
	reason: string | null;
	endsAt: Date | null;
}

export interface Approval {
	requestId: number;
	role: Role;
	endsAt: Date | null;
	note: string | null;
}

/** Tells people about requests. Never throws; it schedules the send. */
export interface RequestNotifier {
	requestMade(view: RoleRequestView): void;
	requestDecided(view: RoleRequestView, email: string | null): void;
}

export interface RequestDeps {
	notify: RequestNotifier;
}

function forbid(message: string): never {
	throw new ApiError(403, "forbidden", message);
}

function conflict(message: string): never {
	throw new ApiError(409, "conflict", message);
}

function invalid(message: string): never {
	throw new ApiError(422, "invalid", message);
}

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d === null ? null : d.toISOString());

/** Trimmed text, null when empty. */
function textOrNull(value: string | null, max: number, what: string) {
	const text = value?.trim() ?? "";
	if (text.length > max) invalid(`the ${what} is at most ${max} characters`);
	return text === "" ? null : text;
}

/**
 * The requester's email from their sign-in account, or null when only the
 * auth package's placeholder (`<sub>@users.<app>.invalid`) or nothing is
 * known (request.email-requester).
 */
export async function requesterEmail(
	db: Conn,
	sub: string | null,
): Promise<string | null> {
	if (sub === null) return null;
	const [row] = await db
		.select({ email: authUser.email })
		.from(authAccount)
		.innerJoin(authUser, eq(authUser.id, authAccount.userId))
		.where(eq(authAccount.accountId, sub))
		.limit(1);
	const email = row?.email.trim() ?? "";
	if (email === "" || email.toLowerCase().endsWith(".invalid")) return null;
	return email;
}

function toView(
	row: RoleRequestRow,
	device: DeviceSummary | null,
): RoleRequestView {
	return {
		id: row.id,
		status: row.status,
		deviceId: row.deviceId,
		deviceName: row.deviceName,
		device,
		requesterName: row.requesterName,
		requesterHasEmail: row.requesterEmail !== null,
		newcomer: row.newcomer,
		fromRole: row.fromRole,
		role: row.role,
		reason: row.reason,
		endsAt: isoOrNull(row.endsAt),
		askedAt: iso(row.askedAt),
		decidedAt: isoOrNull(row.decidedAt),
		decidedBy: row.decidedBy,
		approvedRole: row.approvedRole,
		approvedEndsAt: isoOrNull(row.approvedEndsAt),
		note: row.note,
	};
}

async function views(
	db: Conn,
	rows: readonly RoleRequestRow[],
): Promise<RoleRequestView[]> {
	const ids = [
		...new Set(rows.flatMap((r) => (r.deviceId === null ? [] : [r.deviceId]))),
	];
	const devices = await deviceSummaries(db, ids);
	return rows.map((r) =>
		toView(r, r.deviceId === null ? null : (devices.get(r.deviceId) ?? null)),
	);
}

/** One request as the UI shows it; 404 when there is none. */
export async function requestView(
	db: Conn,
	id: number,
): Promise<RoleRequestView> {
	const [row] = await db
		.select()
		.from(roleRequests)
		.where(eq(roleRequests.id, id));
	if (!row) throw new ApiError(404, "not_found", "no such request");
	const [view] = await views(db, [row]);
	if (!view) throw new Error("request view vanished");
	return view;
}

async function personOf(
	db: Conn,
	key: string,
): Promise<{ id: string; name: string } | null> {
	const [person] = await db
		.select({ id: people.id, name: people.name })
		.from(people)
		.where(eq(people.authSub, key));
	return person ?? null;
}

/**
 * Why `who` may not ask for a role on this device, or null when they may
 * (request.one-role-one-device): a device they own, or the device they are
 * on when it has no owner. A newcomer may ask only for the device they are
 * on.
 */
export function askRefusal(
	who: Pick<Asker, "member">,
	personId: string | null,
	device: { id: string; ownerId: string | null },
	hereId: string | null,
): string | null {
	const isHere = device.id === hereId;
	if (!who.member && !isHere)
		return "until you are let in, you can ask only for the device you are using";
	if (personId !== null && device.ownerId === personId) return null;
	if (device.ownerId !== null) return "someone else owns this device";
	if (!isHere)
		return "you can ask only for a device you own or the one you are using";
	return null;
}

/**
 * Ask for one role on one device (request.one-role-one-device,
 * request.any-role). A new request replaces the device's open one
 * (request.one-open-per-device). The admins hear of it after commit
 * (request.email-admins).
 */
export async function askForRole(
	db: Conn,
	who: Asker,
	here: ThisDeviceView | null,
	input: AskInput,
	deps: RequestDeps,
	now: Date = new Date(),
): Promise<RoleRequestView> {
	const reason = textOrNull(input.reason, MAX_REASON, "reason");
	if (input.endsAt !== null) {
		const ahead = input.endsAt.getTime() - now.getTime();
		if (ahead <= MIN_END_MS)
			invalid("the end date is at least a few minutes from now");
		if (ahead > MAX_END_MS) invalid("the end date is at most a year away");
	}
	const person = await personOf(db, who.key);
	const email = await requesterEmail(db, who.sub);
	const id = await db.transaction(async (tx) => {
		const device = await loadDevice(tx, input.deviceId);
		const refusal = askRefusal(
			who,
			person?.id ?? null,
			device,
			here?.device.id ?? null,
		);
		if (refusal !== null) forbid(refusal);
		if (device.role === input.role && device.roleEndsAt === null)
			invalid(`this device already has the ${input.role} role`);
		await tx
			.update(roleRequests)
			.set({
				status: "replaced",
				decidedAt: now,
				decidedBy: who.key,
				note: "replaced by a newer request",
			})
			.where(
				and(
					eq(roleRequests.deviceId, device.id),
					eq(roleRequests.status, "open"),
				),
			);
		const [row] = await tx
			.insert(roleRequests)
			.values({
				deviceId: device.id,
				deviceName:
					(await deviceSummaries(tx, [device.id])).get(device.id)?.label ??
					device.id,
				requesterSub: who.key,
				requesterPersonId: person?.id ?? null,
				requesterName: person?.name ?? who.username,
				requesterEmail: email,
				newcomer: !who.member,
				fromRole: device.role,
				role: input.role,
				reason,
				endsAt: input.endsAt,
				askedAt: now,
			})
			.returning({ id: roleRequests.id });
		if (!row) throw new Error("role_requests insert returned nothing");
		await publish(tx, who.source);
		return row.id;
	});
	const view = await requestView(db, id);
	deps.notify.requestMade(view);
	return view;
}

/** The requester withdraws their open request. */
export async function withdrawRequest(
	db: Conn,
	who: Pick<Asker, "key" | "source">,
	requestId: number,
	now: Date = new Date(),
): Promise<void> {
	await db.transaction(async (tx) => {
		const request = await lockRequest(tx, requestId);
		if (request.requesterSub !== who.key)
			forbid("only the person who asked can withdraw it");
		if (request.status !== "open") conflict("this request is already closed");
		await tx
			.update(roleRequests)
			.set({ status: "cancelled", decidedAt: now, decidedBy: who.key })
			.where(eq(roleRequests.id, requestId));
		await publish(tx, who.source);
	});
}

async function lockRequest(tx: Tx, id: number): Promise<RoleRequestRow> {
	const [row] = await tx
		.select()
		.from(roleRequests)
		.where(eq(roleRequests.id, id))
		.for("update");
	if (!row) throw new ApiError(404, "not_found", "no such request");
	return row;
}

/**
 * An admin approves an open request, as asked or with another role or end
 * date (request.admin-decides, request.approve-applies). The device gets the
 * role through the one role writer; with an end date it falls back to the
 * role it has at approval, or to that role's own fallback when it is
 * temporary (role.end-date). A device with no owner gets
 * the requester. A newcomer is let in first (request.newcomer-admitted).
 */
export async function approveRequest(
	db: Conn,
	actor: Actor,
	adminName: string,
	input: Approval,
	deps: RequestDeps & { approveAccess(sub: string): Promise<void> },
	now: Date = new Date(),
): Promise<RoleRequestView> {
	if (!actor.admin) forbid("only an admin may decide a request");
	const note = textOrNull(input.note, MAX_REASON, "note");
	if (input.endsAt !== null && input.endsAt.getTime() <= now.getTime())
		invalid("the end date has passed");
	const [request] = await db
		.select()
		.from(roleRequests)
		.where(eq(roleRequests.id, input.requestId));
	if (!request) throw new ApiError(404, "not_found", "no such request");
	if (request.status !== "open") conflict("this request is already closed");
	if (request.newcomer) await letIn(db, request.requesterSub, deps);

	const changed = await db.transaction(async (tx) => {
		// The device row first, then the request row: the order askForRole,
		// deleteDevice, merge and expireUnnamed lock them in, so none of them
		// can deadlock with this. Deleting or merging the device cancels or
		// moves the request under that device lock, so it is checked after.
		const [device] =
			request.deviceId === null
				? []
				: await tx
						.select()
						.from(knownDevices)
						.where(eq(knownDevices.id, request.deviceId))
						.for("update");
		const locked = await lockRequest(tx, input.requestId);
		if (locked.status !== "open") conflict("this request is already closed");
		if (!device || locked.deviceId !== device.id)
			conflict("the device changed; reload and decide again");
		const person =
			locked.newcomer || device.ownerId === null
				? await personIn(tx, locked.requesterSub, locked.requesterName)
				: null;
		const ownerId = device.ownerId ?? person?.id;
		const roleChanged = await applyRole(tx, device, input.role, actor, {
			...(ownerId === undefined ? {} : { ownerId }),
			...(input.endsAt === null
				? {}
				: {
						temporary: {
							endsAt: input.endsAt,
							fallback: fallbackAfterApproval(device),
						},
					}),
		});
		await tx
			.update(roleRequests)
			.set({
				status: "approved",
				decidedAt: now,
				decidedBy: adminName,
				approvedRole: input.role,
				approvedEndsAt: input.endsAt,
				note,
				requesterPersonId: person?.id ?? locked.requesterPersonId,
			})
			.where(eq(roleRequests.id, locked.id));
		return roleChanged;
	});
	if (changed) wifiMetrics().roleChanges.inc();
	const view = await requestView(db, input.requestId);
	deps.notify.requestDecided(view, request.requesterEmail);
	return view;
}

/**
 * Let a newcomer in through the auth package: a pending access request is
 * approved in Authentik; an approved one was approved by an earlier attempt
 * that failed after it, so it is skipped; none is a conflict.
 */
async function letIn(
	db: Conn,
	sub: string,
	deps: { approveAccess(sub: string): Promise<void> },
): Promise<void> {
	const [access] = await db
		.select({ status: accessRequests.status })
		.from(accessRequests)
		.where(eq(accessRequests.sub, sub));
	if (!access)
		conflict(
			"this person has no sign-in request to approve; ask them to sign in again",
		);
	if (access.status === "approved") return;
	await deps.approveAccess(sub);
}

/** An admin refuses an open request, with an optional note. The device keeps its role; the person may ask again. */
export async function refuseRequest(
	db: Conn,
	actor: Actor,
	adminName: string,
	input: { requestId: number; note: string | null },
	deps: RequestDeps,
	now: Date = new Date(),
): Promise<RoleRequestView> {
	if (!actor.admin) forbid("only an admin may decide a request");
	const note = textOrNull(input.note, MAX_REASON, "note");
	const email = await db.transaction(async (tx) => {
		const request = await lockRequest(tx, input.requestId);
		if (request.status !== "open") conflict("this request is already closed");
		await tx
			.update(roleRequests)
			.set({ status: "refused", decidedAt: now, decidedBy: adminName, note })
			.where(eq(roleRequests.id, request.id));
		await publish(tx, actor.source);
		return request.requesterEmail;
	});
	const view = await requestView(db, input.requestId);
	deps.notify.requestDecided(view, email);
	return view;
}

/** A person's own requests, newest first (request.status-visible). */
export async function listRequestsOf(
	db: Conn,
	requesterKey: string,
): Promise<RoleRequestView[]> {
	const rows = await db
		.select()
		.from(roleRequests)
		.where(eq(roleRequests.requesterSub, requesterKey))
		.orderBy(desc(roleRequests.askedAt), desc(roleRequests.id));
	return views(db, rows);
}

/** A would-block count's `<proto>/<port>` as a one-address grant. */
function blockedGrant(dst: string, port: string): Grant | null {
	const [proto, ports] = port.split("/");
	if ((proto !== "tcp" && proto !== "udp") || !ports || !/^\d+$/.test(ports))
		return null;
	return { dst: `${dst}/32`, proto, ports };
}

/** Whether a role's grants allow a counted connection. */
export function roleAllows(role: Role, dst: string, port: string): boolean {
	const asked = blockedGrant(dst, port) ?? {
		// Other protocols: only a grant for every protocol allows them.
		dst: `${dst}/32`,
		proto: "any",
		ports: "any",
	};
	return grantsOf(role).some((g) => covers(g, asked));
}

/**
 * Request cards for admins: every open request, oldest first; or the ones
 * decided in the last 30 days (approved, refused or cancelled; a replaced
 * request lives on as its replacement), newest first.
 */
export async function listRequestCards(
	db: Conn,
	status: "open" | "decided",
	now: Date = new Date(),
): Promise<AdminRequestCard[]> {
	const rows =
		status === "open"
			? await db
					.select()
					.from(roleRequests)
					.where(eq(roleRequests.status, "open"))
					.orderBy(asc(roleRequests.askedAt), asc(roleRequests.id))
			: await db
					.select()
					.from(roleRequests)
					.where(
						and(
							ne(roleRequests.status, "open"),
							ne(roleRequests.status, "replaced"),
							gte(
								roleRequests.decidedAt,
								new Date(now.getTime() - DECIDED_DAYS * DAY_MS),
							),
						),
					)
					.orderBy(desc(roleRequests.decidedAt), desc(roleRequests.id));
	const list = await views(db, rows);
	const deviceIds = [
		...new Set(list.flatMap((v) => (v.deviceId === null ? [] : [v.deviceId]))),
	];
	const blocks =
		deviceIds.length === 0
			? []
			: await db
					.select({
						deviceId: deviceMacs.deviceId,
						site: wouldBlock.site,
						dst: sql<string>`host(${wouldBlock.dst})`,
						port: wouldBlock.port,
						count: wouldBlock.count,
					})
					.from(wouldBlock)
					.innerJoin(deviceMacs, eq(deviceMacs.mac, wouldBlock.mac))
					.where(inArray(deviceMacs.deviceId, deviceIds))
					.orderBy(desc(wouldBlock.count), asc(wouldBlock.dst));
	return list.map((v) => ({
		...v,
		wouldBlockAllowed: blocks
			.filter(
				(b) => b.deviceId === v.deviceId && roleAllows(v.role, b.dst, b.port),
			)
			.map((b) => ({ site: b.site, dst: b.dst, port: b.port, count: b.count })),
	}));
}

/** The subs of newcomers with an open role request: the sign-in list leaves them to their request card. */
export async function openNewcomerSubs(db: Conn): Promise<Set<string>> {
	const rows = await db
		.select({ sub: roleRequests.requesterSub })
		.from(roleRequests)
		.where(
			and(eq(roleRequests.status, "open"), eq(roleRequests.newcomer, true)),
		);
	return new Set(rows.map((r) => r.sub));
}

/** One device on the request form, with whether the person may ask for it. */
export interface RequestDevice {
	device: DeviceSummary;
	/** The device the request comes from. */
	here: boolean;
	/** Why the person cannot ask for it; null when they can. */
	blocked: string | null;
	openRequest: RoleRequestView | null;
}

/**
 * The devices the request form offers: the one the person is on (blocked
 * with the reason when they may not ask for it), then the ones they own,
 * most recently seen first.
 */
export async function requestDevices(
	db: Conn,
	who: Pick<Asker, "key" | "member">,
	here: ThisDeviceView | null,
): Promise<RequestDevice[]> {
	const person = await personOf(db, who.key);
	const owned =
		person === null || !who.member
			? []
			: await db
					.select({ id: knownDevices.id })
					.from(knownDevices)
					.where(eq(knownDevices.ownerId, person.id))
					.orderBy(sql`${knownDevices.lastSeenAt} desc nulls last`);
	const hereId = here?.device.id ?? null;
	const ids = [
		...(hereId === null ? [] : [hereId]),
		...owned.map((d) => d.id).filter((id) => id !== hereId),
	];
	if (ids.length === 0) return [];
	const owners = new Map(
		(
			await db
				.select({ id: knownDevices.id, ownerId: knownDevices.ownerId })
				.from(knownDevices)
				.where(inArray(knownDevices.id, ids))
		).map((d) => [d.id, d.ownerId]),
	);
	const summaries = await deviceSummaries(db, ids);
	const openRows = await db
		.select()
		.from(roleRequests)
		.where(
			and(inArray(roleRequests.deviceId, ids), eq(roleRequests.status, "open")),
		);
	const openViews = await views(db, openRows);
	return ids.flatMap((id) => {
		const device = summaries.get(id);
		if (!device) return [];
		return [
			{
				device,
				here: id === hereId,
				blocked: askRefusal(
					who,
					person?.id ?? null,
					{ id, ownerId: owners.get(id) ?? null },
					hereId,
				),
				openRequest: openViews.find((v) => v.deviceId === id) ?? null,
			},
		];
	});
}
