/**
 * Server functions for role requests (spec US9): the request form, a
 * person's own requests, and the admins' request cards and decisions. The
 * device a person is on is always found from the request's X-Real-IP.
 *
 * A newcomer (signed in, not let in yet) may use the form and ask for the
 * device they are on, so those paths resolve the user without requiring
 * membership; the rules live in requests.server.ts. Admin functions check
 * the admins group here.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import type { AuthUser, PendingRequestView } from "@viktorbarzin/auth";
import { getLogger } from "@viktorbarzin/log";
import { CLIENT_ID_HEADER } from "@viktorbarzin/realtime/client";
import { sanitizeClientId } from "@viktorbarzin/realtime/server";
import { ApiError } from "@viktorbarzin/runtime";
import { z } from "zod";

import type { HostNames } from "#/lib/access";
import {
	type AdminRequestCard,
	type DeviceSummary,
	REQUEST_TEXT_MAX,
	type RoleRequestView,
	type ThisDeviceView,
} from "#/lib/registry";
import { ROLES, type Role, roleOf } from "#/lib/roles";
import { appAuth, requireMember } from "./auth.server";
import { pool } from "./db.server";
import {
	adminEmails,
	mailOutbox,
	publicOrigin,
	type SmtpSettings,
	smtpSettings,
} from "./env.server";
import { createMailer, createRequestNotifier } from "./mail.server";
import { grantHostNames } from "./networks.server";
import * as registry from "./registry.server";
import * as requests from "./requests.server";
import { clientIp } from "./wifi.server";

const requestId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const note = z.string().max(REQUEST_TEXT_MAX).nullable();
const endsAt = z.iso.datetime({ offset: true }).nullable();

function sourceOf(request: Request): string | null {
	return sanitizeClientId(request.headers.get(CLIENT_ID_HEADER));
}

/** The signed-in person, member or newcomer; 401 when signed out. A newcomer needs an account `sub`. */
async function signedIn(request: Request): Promise<AuthUser> {
	const user = await appAuth.resolveUser(request);
	if (!user) throw new ApiError(401, "unauthorized", "not signed in");
	if (!user.member && user.sub === null)
		throw new ApiError(403, "access_pending", "sign in with an account first");
	return user;
}

function askerOf(user: AuthUser, request: Request): requests.Asker {
	return {
		key: user.sub ?? user.username,
		sub: user.sub,
		username: user.username,
		member: user.member,
		admin: user.admin,
		source: sourceOf(request),
	};
}

async function here(request: Request): Promise<ThisDeviceView | null> {
	const ip = clientIp(request);
	return ip === null ? null : registry.findDeviceByIp(pool.getDb(), ip);
}

/** SMTP settings; a broken mail setup is logged and mail skipped, never a failed request. */
function smtpOrNull(): SmtpSettings | null {
	try {
		return smtpSettings();
	} catch (err) {
		getLogger("wifi.requests").exception(
			"the mail settings are broken; no email is sent",
			err,
		);
		return null;
	}
}

function notifier(): requests.RequestNotifier {
	return createRequestNotifier({
		mailer: createMailer(smtpOrNull(), { outbox: mailOutbox() }),
		adminEmails: adminEmails(),
		origin: publicOrigin(),
	});
}

async function admin(request: Request) {
	const user = await requireMember(request);
	await appAuth.requireAdmin(user);
	const actor = await registry.actorFor(pool.getDb(), user, sourceOf(request));
	return { user, actor };
}

// ------------------------------------------------------------- the form

export interface RequestPage {
	/** The request's address; null when the proxy sent none. */
	ip: string | null;
	/** The device at that address; null off every home network. */
	here: ThisDeviceView | null;
	/** Signed in but not let in yet (request.newcomer-admitted). */
	newcomer: boolean;
	/** The role the person may give the device in use themselves; null for a newcomer. */
	ownRole: Role | null;
	/** The device in use, then the devices the person owns. */
	devices: {
		device: DeviceSummary;
		here: boolean;
		/** Why the person cannot ask for it; null when they can. */
		blocked: string | null;
		openRequest: RoleRequestView | null;
	}[];
	/** The person's requests, newest first. */
	requests: RoleRequestView[];
	/** Registry names for grant addresses; empty for a newcomer. */
	hostNames: HostNames;
}

/** The request form's data. Signed in, member or newcomer. */
export const getRequestPage = createServerFn({ method: "GET" }).handler(
	async (): Promise<RequestPage> => {
		const request = getRequest();
		const user = await signedIn(request);
		const db = pool.getDb();
		const ip = clientIp(request);
		const found = ip === null ? null : await registry.findDeviceByIp(db, ip);
		const asker = askerOf(user, request);
		return {
			ip,
			here: found,
			newcomer: !user.member,
			ownRole: roleOf(user),
			devices: await requests.requestDevices(db, asker, found),
			requests: await requests.listRequestsOf(db, asker.key),
			hostNames: user.member ? await grantHostNames(db) : {},
		};
	},
);

/** Ask for a role on one device (request.one-role-one-device). */
export const askForRole = createServerFn({ method: "POST" })
	.validator(
		z.object({
			deviceId: z.string().uuid(),
			role: z.enum(ROLES),
			reason: z.string().max(REQUEST_TEXT_MAX).nullable(),
			endsAt,
		}),
	)
	.handler(async ({ data }): Promise<RoleRequestView> => {
		const request = getRequest();
		const user = await signedIn(request);
		return requests.askForRole(
			pool.getDb(),
			askerOf(user, request),
			await here(request),
			{
				deviceId: data.deviceId,
				role: data.role,
				reason: data.reason,
				endsAt: data.endsAt === null ? null : new Date(data.endsAt),
			},
			{ notify: notifier() },
		);
	});

/** Withdraw one's own open request. */
export const withdrawRoleRequest = createServerFn({ method: "POST" })
	.validator(z.object({ requestId }))
	.handler(async ({ data }) => {
		const request = getRequest();
		const user = await signedIn(request);
		await requests.withdrawRequest(
			pool.getDb(),
			askerOf(user, request),
			data.requestId,
		);
		return { ok: true as const };
	});

/** The signed-in person's requests, newest first (request.status-visible). */
export const listMyRequests = createServerFn({ method: "GET" }).handler(
	async (): Promise<RoleRequestView[]> => {
		const request = getRequest();
		const user = await signedIn(request);
		return requests.listRequestsOf(pool.getDb(), askerOf(user, request).key);
	},
);

// --------------------------------------------------------------- admins

/** Open requests, oldest first, or those decided in the last 30 days. Admins only. */
export const listRoleRequests = createServerFn({ method: "GET" })
	.validator(z.object({ status: z.enum(["open", "decided"]) }))
	.handler(async ({ data }): Promise<AdminRequestCard[]> => {
		await admin(getRequest());
		return requests.listRequestCards(pool.getDb(), data.status);
	});

/** Approve an open request as asked or changed (request.admin-decides). Admins only. */
export const approveRoleRequest = createServerFn({ method: "POST" })
	.validator(z.object({ requestId, role: z.enum(ROLES), endsAt, note }))
	.handler(async ({ data }): Promise<RoleRequestView> => {
		const { user, actor } = await admin(getRequest());
		return requests.approveRequest(
			pool.getDb(),
			actor,
			user.username,
			{
				requestId: data.requestId,
				role: data.role,
				endsAt: data.endsAt === null ? null : new Date(data.endsAt),
				note: data.note,
			},
			{
				notify: notifier(),
				approveAccess: (sub) => appAuth.approveRequest(user, sub),
			},
		);
	});

/** Refuse an open request with an optional note. Admins only. */
export const refuseRoleRequest = createServerFn({ method: "POST" })
	.validator(z.object({ requestId, note }))
	.handler(async ({ data }): Promise<RoleRequestView> => {
		const { user, actor } = await admin(getRequest());
		return requests.refuseRequest(
			pool.getDb(),
			actor,
			user.username,
			{ requestId: data.requestId, note: data.note },
			{ notify: notifier() },
		);
	});

/** Sign-ins waiting to be let in that have no open role request (those are decided on their card). Admins only. */
export const listSignInRequests = createServerFn({ method: "GET" }).handler(
	async (): Promise<PendingRequestView[]> => {
		const { user } = await admin(getRequest());
		const waiting = await appAuth.listPendingRequests(user);
		const asked = await requests.openNewcomerSubs(pool.getDb());
		return waiting.filter((r) => !asked.has(r.sub));
	},
);
