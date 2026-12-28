/**
 * Server functions for the Device registry's pages (internal RPC; routers and
 * consumers use the /api routes). The device a person is on is always found
 * from the request's X-Real-IP, never from the client's input. The registry
 * (registry.server.ts) checks the people rules (owners, self-service, merges);
 * these functions check sign-in and, for admin pages, the admins group.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { CLIENT_ID_HEADER } from "@viktorbarzin/realtime/client";
import { sanitizeClientId } from "@viktorbarzin/realtime/server";
import { ApiError } from "@viktorbarzin/runtime";
import { asc } from "drizzle-orm";
import { z } from "zod";

import type { HostNames } from "#/lib/access";
import {
	type ConflictView,
	type KnownDeviceView,
	type MergeSuggestionView,
	type PersonView,
	type RoleRequestView,
	SITE_MANAGES,
	SITE_MODES,
	type SiteView,
	type TailnetStatusView,
	type ThisDeviceView,
} from "#/lib/registry";
import { ROLES } from "#/lib/roles";
import { appAuth, requireMember } from "./auth.server";
import { memberChecks } from "./db/schema.server";
import { pool } from "./db.server";
import { tailnetPushEnabled } from "./env.server";
import { grantHostNames } from "./networks.server";
import * as registry from "./registry.server";
import { requestView } from "./requests.server";
import { readTailnetStatus } from "./tailnet.server";
import { clientIp } from "./wifi.server";

const role = z.enum(ROLES).nullable();
const id = z.string().uuid();
const name = z.string().trim().max(63);
const optionalText = z.string().trim().max(255).nullable().optional();
const site = z.string().min(1).max(32);
const ipv4 = z.string().trim().max(15);

function sourceOf(request: Request): string | null {
	return sanitizeClientId(request.headers.get(CLIENT_ID_HEADER));
}

/** An empty name field clears the name. */
function nameOrNull(value: string | null): string | null {
	return value === null || value === "" ? null : value;
}

/** The signed-in member as a registry actor. */
async function memberActor(request: Request) {
	const user = await requireMember(request);
	const actor = await registry.actorFor(pool.getDb(), user, sourceOf(request));
	return { user, actor };
}

/** The signed-in admin as a registry actor, or a 403. */
async function adminActor(request: Request) {
	const user = await requireMember(request);
	await appAuth.requireAdmin(user);
	const actor = await registry.actorFor(pool.getDb(), user, sourceOf(request));
	return { user, actor };
}

/** The device the request comes from, or a 404 when it is on no main LAN the registry knows. */
async function deviceHere(request: Request): Promise<ThisDeviceView> {
	const ip = clientIp(request);
	const found =
		ip === null ? null : await registry.findDeviceByIp(pool.getDb(), ip);
	if (!found)
		throw new ApiError(
			404,
			"not_found",
			"this device is not on the main network of a site the registry knows",
		);
	return found;
}

// ------------------------------------------------------------ this device

export interface ThisDevicePage {
	/** The request's address; null when the proxy sent none. */
	ip: string | null;
	/** The device at that address, at any site; null off every main LAN. */
	here: ThisDeviceView | null;
	/** The signed-in person's `people.id`; null signed out or before their first claim. */
	personId: string | null;
	/** The devices the signed-in person owns. */
	mine: KnownDeviceView[];
	/** Open merge suggestions about the signed-in person's devices (or this one). */
	suggestions: MergeSuggestionView[];
	/** Signed in but not let in yet: they may ask for a role for this device (request.newcomer-admitted). */
	newcomer: boolean;
	/** Registry names for grant addresses (access.role-reaches-by-name); empty unless a member. */
	hostNames: HostNames;
	/** This device's open role request; null signed out or when it has none. */
	openRequest: RoleRequestView | null;
}

/** The device this request comes from, at any site, and the signed-in person's devices; no sign-in needed. */
export const thisDevice = createServerFn({ method: "GET" }).handler(
	async (): Promise<ThisDevicePage> => {
		const request = getRequest();
		const db = pool.getDb();
		const ip = clientIp(request);
		const here = ip === null ? null : await registry.findDeviceByIp(db, ip);
		const user = await appAuth.resolveUser(request);
		if (!user)
			return {
				ip,
				here,
				personId: null,
				mine: [],
				suggestions: [],
				newcomer: false,
				hostNames: {},
				openRequest: null,
			};
		const openRequest = here?.device.openRequest
			? await requestView(db, here.device.openRequest.id)
			: null;
		const newcomer = !user.member;
		const hostNames = user.member ? await grantHostNames(db) : {};
		const { personId } = await registry.actorFor(db, user, null);
		if (personId === null)
			return {
				ip,
				here,
				personId,
				mine: [],
				suggestions: [],
				newcomer,
				hostNames,
				openRequest,
			};
		const mine = await registry.listKnownDevices(db, { ownerId: personId });
		const involved = new Set(mine.map((d) => d.id));
		if (here) involved.add(here.device.id);
		const suggestions = (await registry.listSuggestions(db)).filter(
			(s) => involved.has(s.device.id) || involved.has(s.target.id),
		);
		return {
			ip,
			here,
			personId,
			mine,
			suggestions,
			newcomer,
			hostNames,
			openRequest,
		};
	},
);

/** Become the owner of the unowned device this request comes from (edit.claim-unowned). */
export const claimThisDevice = createServerFn({ method: "POST" }).handler(
	async () => {
		const request = getRequest();
		const user = await requireMember(request);
		const here = await deviceHere(request);
		await registry.claim(pool.getDb(), user, here.device.id, sourceOf(request));
		return { ok: true as const };
	},
);

/** Give the device this request comes from the caller's own role, or make it a guest (edit.own-role-self-service). */
export const setOwnRole = createServerFn({ method: "POST" })
	.validator(z.object({ role }))
	.handler(async ({ data }) => {
		const request = getRequest();
		const user = await requireMember(request);
		const here = await deviceHere(request);
		return registry.setOwnRole(
			pool.getDb(),
			user,
			here.device.id,
			data.role,
			sourceOf(request),
		);
	});

/** Rename a device the caller owns, or any device for an admin; an empty name unnames it (edit.owner-names-merges). */
export const renameDevice = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: id, name: name.nullable() }))
	.handler(async ({ data }) => {
		const { actor } = await memberActor(getRequest());
		return registry.setName(
			pool.getDb(),
			data.deviceId,
			nameOrNull(data.name),
			actor,
		);
	});

const mergeInput = z.object({
	sourceId: id,
	targetId: id,
	name: name.nullable(),
	ownerId: id.nullable(),
	/** Admins only; a non-admin's merge keeps a role only when both had it (merge.no-role-gain). */
	role: role.optional(),
});

/** Merge two devices: the owner of both, or an admin (merge.choose-survivor, merge.no-role-gain). */
export const confirmMerge = createServerFn({ method: "POST" })
	.validator(mergeInput)
	.handler(async ({ data }) => {
		const { actor } = await memberActor(getRequest());
		return registry.merge(
			pool.getDb(),
			data.sourceId,
			data.targetId,
			{
				name: nameOrNull(data.name),
				ownerId: data.ownerId,
				...(actor.admin && data.role !== undefined ? { role: data.role } : {}),
			},
			actor,
		);
	});

/** Hide a merge suggestion: an admin, or the owner of either device. */
export const dismissSuggestion = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: id, targetId: id }))
	.handler(async ({ data }) => {
		const { actor } = await memberActor(getRequest());
		await registry.dismissSuggestion(
			pool.getDb(),
			data.deviceId,
			data.targetId,
			actor,
		);
		return { ok: true as const };
	});

// ---------------------------------------------------------------- devices

/** Every Known device with its MACs, sightings, reservations and would-block counts. Admins only. */
export const listKnownDevices = createServerFn({ method: "GET" }).handler(
	async (): Promise<KnownDeviceView[]> => {
		await adminActor(getRequest());
		return registry.listKnownDevices(pool.getDb());
	},
);

/** The tailnet push's last outcome (role.tailnet); null while TAILNET_PUSH is off. Admins only. */
export const getTailnetStatus = createServerFn({ method: "GET" }).handler(
	async (): Promise<TailnetStatusView | null> => {
		await adminActor(getRequest());
		if (!tailnetPushEnabled()) return null;
		return readTailnetStatus(pool.getDb());
	},
);

/** Any role on any device; null makes it a guest (edit.other-roles-admin-only). */
export const setKnownDeviceRole = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: id, role }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.setRole(pool.getDb(), data.deviceId, data.role, actor);
	});

/** Any device's owner, a person from the people list or none (owner.people-list). */
export const setKnownDeviceOwner = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: id, ownerId: id.nullable() }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.setOwner(pool.getDb(), data.deviceId, data.ownerId, actor);
	});

/** Link a Headscale node to a device, or unlink it (device.tailnet-link). */
export const setKnownDeviceTailnetNode = createServerFn({ method: "POST" })
	.validator(
		z.object({
			deviceId: id,
			nodeId: z
				.number()
				.int()
				.positive()
				.max(Number.MAX_SAFE_INTEGER)
				.nullable(),
		}),
	)
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.setTailnetNode(
			pool.getDb(),
			data.deviceId,
			data.nodeId,
			actor,
		);
	});

/** Set or clear one MAC's reservation at a managed site; empty clears it. */
export const setKnownDeviceReservation = createServerFn({ method: "POST" })
	.validator(z.object({ mac: z.string().max(17), site, ip: ipv4.nullable() }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.setReservation(
			pool.getDb(),
			data.mac.toLowerCase(),
			data.site,
			data.ip === null || data.ip === "" ? null : data.ip,
			actor,
		);
	});

/** Delete a device: its name, MACs and reservations go at every site. */
export const deleteKnownDevice = createServerFn({ method: "POST" })
	.validator(z.object({ deviceId: id }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		await registry.deleteDevice(pool.getDb(), data.deviceId, actor);
		return { ok: true as const };
	});

// ----------------------------------------------------------------- people

/** The household people (owner.people-list). Admins only. */
export const listPeople = createServerFn({ method: "GET" }).handler(
	async (): Promise<PersonView[]> => {
		await adminActor(getRequest());
		return registry.listPeople(pool.getDb());
	},
);

const personInput = z.object({
	name: z.string().trim().min(1).max(64),
	authSub: optionalText,
	haPersonSofia: optionalText,
	haPersonLondon: optionalText,
});

/** Empty optional fields are stored as null. */
function personValues(input: z.infer<typeof personInput>) {
	const orNull = (v: string | null | undefined) =>
		v === undefined || v === null || v === "" ? null : v;
	return {
		name: input.name,
		authSub: orNull(input.authSub),
		haPersonSofia: orNull(input.haPersonSofia),
		haPersonLondon: orNull(input.haPersonLondon),
	};
}

export const createPerson = createServerFn({ method: "POST" })
	.validator(personInput)
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.createPerson(pool.getDb(), personValues(data), actor);
	});

export const updatePerson = createServerFn({ method: "POST" })
	.validator(personInput.extend({ id }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		await registry.updatePerson(
			pool.getDb(),
			data.id,
			personValues(data),
			actor,
		);
		return { ok: true as const };
	});

export const deletePerson = createServerFn({ method: "POST" })
	.validator(z.object({ id }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		await registry.deletePerson(pool.getDb(), data.id, actor);
		return { ok: true as const };
	});

/** An account that has signed in to this app, which an admin can link to a person. */
export interface AccountView {
	/** The OIDC `sub`, stored as `people.auth_sub`. */
	sub: string;
	username: string;
}

/** Every account seen at sign-in, by username (owner.people-list). Admins only. */
export const listAccounts = createServerFn({ method: "GET" }).handler(
	async (): Promise<AccountView[]> => {
		await adminActor(getRequest());
		return pool
			.getDb()
			.select({ sub: memberChecks.sub, username: memberChecks.username })
			.from(memberChecks)
			.orderBy(asc(memberChecks.username));
	},
);

// ------------------------------------------------- merges and conflicts

/** Every open merge suggestion (merge.suggest). Admins only. */
export const listSuggestions = createServerFn({ method: "GET" }).handler(
	async (): Promise<MergeSuggestionView[]> => {
		await adminActor(getRequest());
		return registry.listSuggestions(pool.getDb());
	},
);

/** Sync conflicts, newest first (sync.registry-wins-ties, sync.reject-clash). Admins only. */
export const listConflicts = createServerFn({ method: "GET" })
	.validator(z.object({ includeDismissed: z.boolean() }))
	.handler(async ({ data }): Promise<ConflictView[]> => {
		await adminActor(getRequest());
		return registry.listConflicts(pool.getDb(), data);
	});

export const dismissConflict = createServerFn({ method: "POST" })
	.validator(z.object({ id }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		await registry.dismissConflict(pool.getDb(), data.id, actor);
		return { ok: true as const };
	});

// ------------------------------------------------------------------ sites

/**
 * The sites whose router agent applies reservations and role rules. London
 * since phase 1; Sofia since phase 2 step 2, whose agent applies a managed
 * body in log mode and imports the router's reservations on its first
 * managed report. Marking any other site managed would make the registry
 * reserve and publish addresses its router never applies (site.observe-only).
 */
const SITES_WITH_MANAGING_AGENT: ReadonlySet<string> = new Set([
	"london",
	"sofia",
]);

export interface SiteRow extends SiteView {
	/** Its agent can apply what a managed site gets; otherwise only `observe` is offered. */
	agentManages: boolean;
}

/** Every site with its sync status (sync.site-status). Admins only. */
export const listSites = createServerFn({ method: "GET" }).handler(
	async (): Promise<SiteRow[]> => {
		await adminActor(getRequest());
		const rows = await registry.listSites(pool.getDb());
		return rows.map((s) => ({
			...s,
			agentManages: SITES_WITH_MANAGING_AGENT.has(s.id),
		}));
	},
);

/** A site's mode, log or enforce (role.site-mode). */
export const setSiteMode = createServerFn({ method: "POST" })
	.validator(z.object({ site, mode: z.enum(SITE_MODES) }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		return registry.setSiteMode(pool.getDb(), data.site, data.mode, actor);
	});

/** Whether the registry manages a site or only observes it (site.observe-only). */
export const setSiteManage = createServerFn({ method: "POST" })
	.validator(z.object({ site, manage: z.enum(SITE_MANAGES) }))
	.handler(async ({ data }) => {
		const { actor } = await adminActor(getRequest());
		if (data.manage === "manage" && !SITES_WITH_MANAGING_AGENT.has(data.site))
			throw new ApiError(
				409,
				"conflict",
				`the ${data.site} router only observes: its agent applies no reservations or role rules yet`,
			);
		return registry.setSiteManage(pool.getDb(), data.site, data.manage, actor);
	});
