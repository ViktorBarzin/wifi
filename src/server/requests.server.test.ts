/**
 * Role requests (spec US9, request.*, role.end-date) against a real Postgres
 * (TEST_DATABASE_URL). The notifier and the Authentik approval are fakes
 * that record their calls; no mail is sent and no Authentik is called.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { migratedTestDatabase } from "@viktorbarzin/pg/testing";
import { ApiError } from "@viktorbarzin/runtime";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";

import { app } from "#/app.config";
import type { RoleRequestView } from "#/lib/registry";
import type { Role } from "#/lib/roles";
import * as schema from "./db/schema.server";
import {
	type Actor,
	findDeviceByIp,
	listKnownDevices,
	listPeople,
	listSites,
	loadDevice,
	personForUser,
	recordSighting,
	recordWouldBlock,
	setOwner,
	setRole,
} from "./registry.server";
import { cancelOpenRequests } from "./request-lifecycle.server";
import {
	type Asker,
	approveRequest,
	askForRole,
	listRequestCards,
	listRequestsOf,
	openNewcomerSubs,
	type RequestNotifier,
	refuseRequest,
	requestDevices,
	requesterEmail,
	withdrawRequest,
} from "./requests.server";

const adminUrl = process.env.TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof migratedTestDatabase>>;

beforeAll(async () => {
	if (!adminUrl) return;
	database = await migratedTestDatabase({
		adminUrl,
		migrationsFolder: resolve(import.meta.dir, "../../drizzle"),
		lockKey: app.migrationLockKey,
		prefix: "wifi_requests",
	});
});

afterAll(async () => {
	if (!adminUrl) return;
	await database.drop();
});

function db() {
	return drizzle({ client: database.client, schema });
}

const ADMIN: Actor = {
	by: "sub-boss",
	admin: true,
	personId: null,
	source: null,
};
const NOW = new Date("2026-12-28T10:00:00Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const inDays = (n: number) => new Date(NOW.getTime() + n * DAY);

function asker(key: string, member = true): Asker {
	return { key, sub: key, username: key, member, admin: false, source: null };
}

/** A notifier that records what it was asked to send. */
function recorder() {
	const made: RoleRequestView[] = [];
	const decided: { view: RoleRequestView; email: string | null }[] = [];
	const notify: RequestNotifier = {
		requestMade: (view) => made.push(view),
		requestDecided: (view, email) => decided.push({ view, email }),
	};
	return { made, decided, deps: { notify } };
}

let nextHost = 10;
/** A device seen in London at a fresh address; returns its id and the page's view of it. */
async function device(mac: string) {
	const ip = `192.168.8.${nextHost++}`;
	await recordSighting(db(), "london", { mac, ip, hostname: null, at: NOW });
	const here = await findDeviceByIp(db(), ip);
	if (!here) throw new Error(`no device at ${ip}`);
	return { id: here.device.id, here };
}

async function roleOf(id: string) {
	const [v] = await listKnownDevices(db(), { ids: [id] });
	if (!v) throw new Error("no device");
	return {
		role: v.role,
		owner: v.owner?.name ?? null,
		endsAt: v.roleEndsAt,
		fallback: v.roleFallback,
	};
}

async function signedUp(sub: string, email: string, accessStatus?: string) {
	const userId = `user-${sub}`;
	await database.client`insert into auth_user (id, name, email, email_verified, created_at, updated_at)
		values (${userId}, ${sub}, ${email}, true, now(), now())`;
	await database.client`insert into auth_account (id, account_id, provider_id, user_id, created_at, updated_at)
		values (${`acct-${sub}`}, ${sub}, 'authentik', ${userId}, now(), now())`;
	if (accessStatus !== undefined)
		await database.client`insert into access_requests (sub, username, status)
			values (${sub}, ${sub}, ${accessStatus})`;
}

const approveAccessNever = {
	approveAccess: async () => {
		throw new Error("no Authentik call expected");
	},
};

async function rejects(p: Promise<unknown>): Promise<number> {
	try {
		await p;
	} catch (err) {
		if (err instanceof ApiError) return err.status;
		throw err;
	}
	throw new Error("expected a refusal");
}

describe.skipIf(!adminUrl)("asking for a role", () => {
	test("US9.1 request.one-role-one-device: a member on an unowned device asks with a reason and an end date; the admins hear of it and the member sees it waiting", async () => {
		const nina = asker("sub-nina");
		await signedUp("sub-nina", "nina@example.com");
		const { id, here } = await device("a9:00:00:00:00:01");
		const r = recorder();
		const view = await askForRole(
			db(),
			nina,
			here,
			{
				deviceId: id,
				role: "storage",
				reason: "  family photos ",
				endsAt: inDays(7),
			},
			r.deps,
			NOW,
		);
		expect(view).toMatchObject({
			status: "open",
			deviceId: id,
			deviceName: "a9:00:00:00:00:01",
			requesterName: "sub-nina",
			requesterHasEmail: true,
			newcomer: false,
			fromRole: null,
			role: "storage",
			reason: "family photos",
			endsAt: inDays(7).toISOString(),
			device: { id, role: null },
		});
		expect(r.made.map((v) => v.id)).toEqual([view.id]);
		expect(
			(await listRequestsOf(db(), "sub-nina")).map((v) => [v.id, v.status]),
		).toEqual([[view.id, "open"]]);
		expect(
			(await listRequestCards(db(), "open", NOW)).map((c) => c.id),
		).toContain(view.id);
		// The device shows its open request.
		const [known] = await listKnownDevices(db(), { ids: [id] });
		expect(known?.openRequest).toMatchObject({ id: view.id, role: "storage" });
	});

	test("request.email-admins: an unnamed device is named by its MAC and the hostname it announced last, on the card and in the emails", async () => {
		const ip = `192.168.8.${nextHost++}`;
		const mac = "a9:00:00:00:00:1b";
		await recordSighting(db(), "london", {
			mac,
			ip,
			hostname: "old-name",
			at: new Date(NOW.getTime() - HOUR),
		});
		await recordSighting(db(), "london", {
			mac,
			ip,
			hostname: "newbie-tablet",
			at: NOW,
		});
		const here = await findDeviceByIp(db(), ip);
		if (!here) throw new Error(`no device at ${ip}`);
		const r = recorder();
		const view = await askForRole(
			db(),
			asker("sub-newbie"),
			here,
			{ deviceId: here.device.id, role: "media", reason: null, endsAt: null },
			r.deps,
			NOW,
		);
		const label = `${mac} ("newbie-tablet")`;
		expect(view.deviceName).toBe(label);
		expect(view.device?.label).toBe(label);
		expect(r.made[0]?.device?.label).toBe(label);
	});

	test("request.one-role-one-device, request.any-role: a member asks for admin on a device they own but are not using", async () => {
		const person = await personForUser(db(), "sub-owner", "Owner");
		const { id } = await device("a9:00:00:00:00:02");
		await setOwner(db(), id, person.id, ADMIN);
		const view = await askForRole(
			db(),
			asker("sub-owner"),
			null,
			{ deviceId: id, role: "admin", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(view).toMatchObject({ role: "admin", endsAt: null, reason: null });
		expect(view.requesterName).toBe("Owner");
	});

	test("request.one-role-one-device: a person cannot ask for a device someone else owns, here or not, or an unowned one they are not on", async () => {
		const other = await personForUser(db(), "sub-other", "Other");
		const owned = await device("a9:00:00:00:00:03");
		await setOwner(db(), owned.id, other.id, ADMIN);
		const free = await device("a9:00:00:00:00:04");
		const ask = (deviceId: string, here: typeof owned.here | null) =>
			askForRole(
				db(),
				asker("sub-stranger"),
				here,
				{ deviceId, role: "storage", reason: null, endsAt: null },
				recorder().deps,
				NOW,
			);
		expect(await rejects(ask(owned.id, owned.here))).toBe(403);
		expect(await rejects(ask(free.id, owned.here))).toBe(403);
		expect(await rejects(ask(free.id, null))).toBe(403);
	});

	test("request.one-role-one-device: the end date is 5 minutes to a year ahead; the reason at most 500 characters; the device's own permanent role is refused", async () => {
		const { id, here } = await device("a9:00:00:00:00:05");
		await setRole(db(), id, "media", ADMIN);
		const ask = (
			role: Role,
			endsAt: Date | null,
			reason: string | null = null,
		) =>
			askForRole(
				db(),
				asker("sub-limits"),
				here,
				{ deviceId: id, role, reason, endsAt },
				recorder().deps,
				NOW,
			);
		expect(
			await rejects(ask("storage", new Date(NOW.getTime() + 60_000))),
		).toBe(422);
		expect(await rejects(ask("storage", inDays(367)))).toBe(422);
		expect(await rejects(ask("storage", null, "x".repeat(501)))).toBe(422);
		expect(await rejects(ask("media", null))).toBe(422);
		expect((await ask("storage", inDays(366))).status).toBe("open");
	});

	test("US9.4 request.one-open-per-device: a new request for the device replaces the open one", async () => {
		const { id, here } = await device("a9:00:00:00:00:06");
		const first = await askForRole(
			db(),
			asker("sub-twice"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const second = await askForRole(
			db(),
			asker("sub-twice"),
			here,
			{ deviceId: id, role: "media", reason: "the TV", endsAt: null },
			recorder().deps,
			NOW,
		);
		const mine = await listRequestsOf(db(), "sub-twice");
		expect(mine.map((v) => [v.id, v.status])).toEqual([
			[second.id, "open"],
			[first.id, "replaced"],
		]);
		const cards = await listRequestCards(db(), "open", NOW);
		expect(cards.filter((c) => c.deviceId === id).map((c) => c.id)).toEqual([
			second.id,
		]);
	});

	test("request.status-visible: the requester withdraws an open request; nobody else can", async () => {
		const { id, here } = await device("a9:00:00:00:00:07");
		const view = await askForRole(
			db(),
			asker("sub-withdraw"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(
			await rejects(
				withdrawRequest(db(), { key: "sub-someone", source: null }, view.id),
			),
		).toBe(403);
		await withdrawRequest(db(), { key: "sub-withdraw", source: null }, view.id);
		expect((await listRequestsOf(db(), "sub-withdraw"))[0]).toMatchObject({
			status: "cancelled",
			decidedBy: "sub-withdraw",
		});
		expect(
			await rejects(
				withdrawRequest(db(), { key: "sub-withdraw", source: null }, view.id),
			),
		).toBe(409);
	});

	test("the request form offers the device in use and the person's own devices, and says why one is blocked", async () => {
		const me = await personForUser(db(), "sub-form", "Form");
		const someone = await personForUser(db(), "sub-form-other", "Someone");
		const mine = await device("a9:00:00:00:00:08");
		await setOwner(db(), mine.id, me.id, ADMIN);
		const theirs = await device("a9:00:00:00:00:09");
		await setOwner(db(), theirs.id, someone.id, ADMIN);
		const list = await requestDevices(
			db(),
			{ key: "sub-form", member: true },
			theirs.here,
		);
		expect(list.map((d) => [d.device.id, d.here, d.blocked])).toEqual([
			[theirs.id, true, "someone else owns this device"],
			[mine.id, false, null],
		]);
	});
});

describe.skipIf(!adminUrl)("deciding a request", () => {
	test("US9.2 request.approve-applies, request.email-requester: approved as asked, the device has the role at every site, the requester owns it and gets an email", async () => {
		await signedUp("sub-ana", "ana@example.com");
		const { id, here } = await device("a9:00:00:00:00:10");
		const view = await askForRole(
			db(),
			asker("sub-ana"),
			here,
			{ deviceId: id, role: "storage", reason: "photos", endsAt: inDays(7) },
			recorder().deps,
			NOW,
		);
		const before = await listSites(db());
		const r = recorder();
		const approved = await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "storage", endsAt: inDays(7), note: null },
			{ ...r.deps, ...approveAccessNever },
			NOW,
		);
		expect(approved).toMatchObject({
			status: "approved",
			decidedBy: "boss",
			approvedRole: "storage",
			approvedEndsAt: inDays(7).toISOString(),
			decidedAt: NOW.toISOString(),
		});
		expect(await roleOf(id)).toEqual({
			role: "storage",
			owner: "sub-ana",
			endsAt: inDays(7).toISOString(),
			fallback: null,
		});
		// Every site's router hears of it.
		const after = await listSites(db());
		for (const s of after)
			expect(s.version).toBeGreaterThan(
				before.find((b) => b.id === s.id)?.version ?? 0,
			);
		expect(r.decided.map((d) => [d.view.id, d.email])).toEqual([
			[view.id, "ana@example.com"],
		]);
	});

	test("US9.2 request.admin-decides: approved with another role and a shorter end date", async () => {
		const { id, here } = await device("a9:00:00:00:00:11");
		const view = await askForRole(
			db(),
			asker("sub-bo"),
			here,
			{ deviceId: id, role: "admin", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const ends = new Date(NOW.getTime() + HOUR);
		const approved = await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "media", endsAt: ends, note: "the TV only" },
			{ ...recorder().deps, ...approveAccessNever },
			NOW,
		);
		expect(approved).toMatchObject({
			role: "admin",
			approvedRole: "media",
			approvedEndsAt: ends.toISOString(),
			note: "the TV only",
		});
		expect(await roleOf(id)).toMatchObject({
			role: "media",
			endsAt: ends.toISOString(),
			fallback: null,
		});
	});

	test("role.end-date: the fallback is the role at approval, not when asked", async () => {
		const { id, here } = await device("a9:00:00:00:00:12");
		await setRole(db(), id, "iot", ADMIN);
		const view = await askForRole(
			db(),
			asker("sub-fallback"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: inDays(1) },
			recorder().deps,
			NOW,
		);
		expect(view.fromRole).toBe("iot");
		await setRole(db(), id, "media", ADMIN);
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "storage", endsAt: inDays(1), note: null },
			{ ...recorder().deps, ...approveAccessNever },
			NOW,
		);
		expect(await roleOf(id)).toMatchObject({
			role: "storage",
			fallback: "media",
		});
	});

	test("role.end-date: approving over a temporary role keeps that role's own fallback, so no temporary role becomes permanent", async () => {
		const { id, here } = await device("a9:00:00:00:00:1f");
		const who = asker("sub-extends");
		const approve = async (role: Role, endsAt: Date) => {
			const view = await askForRole(
				db(),
				who,
				here,
				{ deviceId: id, role, reason: null, endsAt },
				recorder().deps,
				NOW,
			);
			await approveRequest(
				db(),
				ADMIN,
				"boss",
				{ requestId: view.id, role, endsAt, note: null },
				{ ...recorder().deps, ...approveAccessNever },
				NOW,
			);
		};
		// A guest gets storage until day 3, then the owner extends it to day 10.
		await approve("storage", inDays(3));
		await approve("storage", inDays(10));
		expect(await roleOf(id)).toMatchObject({
			role: "storage",
			endsAt: inDays(10).toISOString(),
			fallback: null,
		});
		// A permanent iot device gets admin until day 3, then media until day 5:
		// it still goes back to iot, never keeps admin.
		await setRole(db(), id, "iot", ADMIN);
		await approve("admin", inDays(3));
		await approve("media", inDays(5));
		expect(await roleOf(id)).toMatchObject({
			role: "media",
			endsAt: inDays(5).toISOString(),
			fallback: "iot",
		});
	});

	test("request.approve-applies: a device that has an owner keeps it", async () => {
		const owner = await personForUser(db(), "sub-keeps", "Keeper");
		const { id } = await device("a9:00:00:00:00:13");
		await setOwner(db(), id, owner.id, ADMIN);
		const view = await askForRole(
			db(),
			asker("sub-keeps"),
			null,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "storage", endsAt: null, note: null },
			{ ...recorder().deps, ...approveAccessNever },
			NOW,
		);
		expect(await roleOf(id)).toEqual({
			role: "storage",
			owner: "Keeper",
			endsAt: null,
			fallback: null,
		});
	});

	test("US9.3 request.admin-decides: refused with a note, the device keeps its role, the requester hears the note and may ask again", async () => {
		await signedUp("sub-teo", "teo@example.com");
		const { id, here } = await device("a9:00:00:00:00:14");
		await setRole(db(), id, "iot", ADMIN);
		const view = await askForRole(
			db(),
			asker("sub-teo"),
			here,
			{ deviceId: id, role: "admin", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const r = recorder();
		const refused = await refuseRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, note: "storage is enough" },
			r.deps,
			NOW,
		);
		expect(refused).toMatchObject({
			status: "refused",
			note: "storage is enough",
			decidedBy: "boss",
		});
		expect((await roleOf(id)).role).toBe("iot");
		expect(r.decided.map((d) => [d.view.note, d.email])).toEqual([
			["storage is enough", "teo@example.com"],
		]);
		const again = await askForRole(
			db(),
			asker("sub-teo"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(again.status).toBe("open");
		const decided = await listRequestCards(db(), "decided", NOW);
		expect(decided.find((c) => c.id === view.id)?.status).toBe("refused");
	});

	test("request.admin-decides: only an open request is decided, only by an admin, and never with an end date in the past", async () => {
		const { id, here } = await device("a9:00:00:00:00:15");
		const view = await askForRole(
			db(),
			asker("sub-closed"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const deps = { ...recorder().deps, ...approveAccessNever };
		expect(
			await rejects(
				approveRequest(
					db(),
					{ ...ADMIN, admin: false },
					"nobody",
					{ requestId: view.id, role: "storage", endsAt: null, note: null },
					deps,
					NOW,
				),
			),
		).toBe(403);
		expect(
			await rejects(
				approveRequest(
					db(),
					ADMIN,
					"boss",
					{
						requestId: view.id,
						role: "storage",
						endsAt: new Date(NOW.getTime() - 1000),
						note: null,
					},
					deps,
					NOW,
				),
			),
		).toBe(422);
		await refuseRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, note: null },
			deps,
			NOW,
		);
		expect(
			await rejects(
				approveRequest(
					db(),
					ADMIN,
					"boss",
					{ requestId: view.id, role: "storage", endsAt: null, note: null },
					deps,
					NOW,
				),
			),
		).toBe(409);
	});

	test("request.admin-decides: an approval racing a device delete waits for the device, so it is refused with a 409, not a deadlock", async () => {
		const { id, here } = await device("a9:00:00:00:00:1a");
		const view = await askForRole(
			db(),
			asker("sub-race"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		// A writer that locks the device, then its requests, as deleteDevice,
		// merge and expireUnnamed do; it pauses between the two.
		let locked!: () => void;
		const holding = new Promise<void>((done) => {
			locked = done;
		});
		let release!: () => void;
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const writer = db().transaction(async (tx) => {
			await loadDevice(tx, id);
			locked();
			await gate;
			await cancelOpenRequests(tx, [id], "the device was deleted");
		});
		await holding;
		const approving = rejects(
			approveRequest(
				db(),
				ADMIN,
				"boss",
				{ requestId: view.id, role: "storage", endsAt: null, note: null },
				{ ...recorder().deps, ...approveAccessNever },
				NOW,
			),
		);
		// Wait until the approval is blocked on a row lock, then let the writer
		// go on. The test client's two connections are both busy by then.
		const watcher = new SQL({ url: database.url, max: 1 });
		for (;;) {
			const [row]: { n: number }[] = await watcher`
				select count(*)::int as n from pg_stat_activity
				where datname = current_database() and wait_event_type = 'Lock'`;
			if ((row?.n ?? 0) > 0) break;
			await Bun.sleep(10);
		}
		await watcher.close();
		release();
		await writer;
		expect(await approving).toBe(409);
	});

	test("request.email-requester: a requester with no email, or only the placeholder, gets nothing", async () => {
		await signedUp("sub-noemail", "sub-noemail@users.wifi.invalid");
		expect(await requesterEmail(db(), "sub-noemail")).toBeNull();
		expect(await requesterEmail(db(), "sub-never-signed-in")).toBeNull();
		expect(await requesterEmail(db(), null)).toBeNull();
		const { id, here } = await device("a9:00:00:00:00:16");
		const view = await askForRole(
			db(),
			asker("sub-noemail"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(view.requesterHasEmail).toBe(false);
		const r = recorder();
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "storage", endsAt: null, note: null },
			{ ...r.deps, ...approveAccessNever },
			NOW,
		);
		expect(r.decided.map((d) => d.email)).toEqual([null]);
	});

	test("the admin card lists the would-block counts the asked role would allow", async () => {
		const { id, here } = await device("a9:00:00:00:00:17");
		await recordWouldBlock(db(), "london", [
			{
				mac: "a9:00:00:00:00:17",
				dst: "192.168.1.13",
				port: "tcp/445",
				count: 14,
			},
			{
				mac: "a9:00:00:00:00:17",
				dst: "10.0.20.100",
				port: "tcp/6443",
				count: 3,
			},
		]);
		const view = await askForRole(
			db(),
			asker("sub-blocked"),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const card = (await listRequestCards(db(), "open", NOW)).find(
			(c) => c.id === view.id,
		);
		expect(card?.wouldBlockAllowed).toEqual([
			{ site: "london", dst: "192.168.1.13", port: "tcp/445", count: 14 },
		]);
	});
});

describe.skipIf(!adminUrl)("newcomers", () => {
	test("US9.7 request.newcomer-admitted: a person not yet let in asks for the device they use; approval lets them in, records them and gives the role", async () => {
		await signedUp("sub-new", "new@example.com", "pending");
		const { id, here } = await device("a9:00:00:00:00:20");
		const view = await askForRole(
			db(),
			asker("sub-new", false),
			here,
			{ deviceId: id, role: "storage", reason: "new here", endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(view.newcomer).toBe(true);
		expect(await openNewcomerSubs(db())).toContain("sub-new");
		const approved: string[] = [];
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "storage", endsAt: null, note: null },
			{
				...recorder().deps,
				approveAccess: async (sub) => {
					approved.push(sub);
					await database.client`update access_requests set status = 'approved' where sub = ${sub}`;
				},
			},
			NOW,
		);
		expect(approved).toEqual(["sub-new"]);
		expect(
			(await listPeople(db())).find((p) => p.authSub === "sub-new"),
		).toMatchObject({
			name: "sub-new",
			devices: 1,
		});
		expect(await roleOf(id)).toMatchObject({
			role: "storage",
			owner: "sub-new",
		});
		expect((await listRequestsOf(db(), "sub-new"))[0]?.status).toBe("approved");
		expect(await openNewcomerSubs(db())).not.toContain("sub-new");
	});

	test("US9.7 request.newcomer-admitted: a newcomer may ask only for the device they are using", async () => {
		const { id } = await device("a9:00:00:00:00:21");
		const other = await device("a9:00:00:00:00:22");
		expect(
			await rejects(
				askForRole(
					db(),
					asker("sub-new2", false),
					other.here,
					{ deviceId: id, role: "storage", reason: null, endsAt: null },
					recorder().deps,
					NOW,
				),
			),
		).toBe(403);
	});

	test("request.newcomer-admitted: an Authentik failure leaves the request open and the device unchanged; the retry approves it", async () => {
		await signedUp("sub-retry", "retry@example.com", "pending");
		const { id, here } = await device("a9:00:00:00:00:23");
		const view = await askForRole(
			db(),
			asker("sub-retry", false),
			here,
			{ deviceId: id, role: "storage", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		const failing = {
			...recorder().deps,
			approveAccess: async () => {
				throw new ApiError(502, "authentik_unavailable", "Authentik is down");
			},
		};
		const input = {
			requestId: view.id,
			role: "storage" as const,
			endsAt: null,
			note: null,
		};
		expect(
			await rejects(approveRequest(db(), ADMIN, "boss", input, failing, NOW)),
		).toBe(502);
		expect((await listRequestsOf(db(), "sub-retry"))[0]?.status).toBe("open");
		expect((await roleOf(id)).role).toBeNull();
		const calls: string[] = [];
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			input,
			{
				...recorder().deps,
				approveAccess: async (sub) => {
					calls.push(sub);
				},
			},
			NOW,
		);
		expect(calls).toEqual(["sub-retry"]);
		expect((await roleOf(id)).role).toBe("storage");
	});

	test("request.newcomer-admitted: an access request already approved by an earlier attempt is not approved twice; none at all is a conflict", async () => {
		await signedUp("sub-half", "half@example.com", "approved");
		const { id, here } = await device("a9:00:00:00:00:24");
		const view = await askForRole(
			db(),
			asker("sub-half", false),
			here,
			{ deviceId: id, role: "media", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		await approveRequest(
			db(),
			ADMIN,
			"boss",
			{ requestId: view.id, role: "media", endsAt: null, note: null },
			{ ...recorder().deps, ...approveAccessNever },
			NOW,
		);
		expect((await roleOf(id)).role).toBe("media");

		const lost = await device("a9:00:00:00:00:25");
		const orphan = await askForRole(
			db(),
			asker("sub-no-access-row", false),
			lost.here,
			{ deviceId: lost.id, role: "media", reason: null, endsAt: null },
			recorder().deps,
			NOW,
		);
		expect(
			await rejects(
				approveRequest(
					db(),
					ADMIN,
					"boss",
					{ requestId: orphan.id, role: "media", endsAt: null, note: null },
					{ ...recorder().deps, ...approveAccessNever },
					NOW,
				),
			),
		).toBe(409);
	});
});
