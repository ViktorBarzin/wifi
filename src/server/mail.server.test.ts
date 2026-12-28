/**
 * Role request emails (request.email-admins, request.email-requester).
 * The transport is a recorder; no mail server is called.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RoleRequestView } from "#/lib/registry";
import {
	createMailer,
	createRequestNotifier,
	type Mail,
	type Mailer,
	MailSkipped,
	requestDecidedMail,
	requestMadeMail,
	smtpTransportOptions,
} from "./mail.server";
import { wifiMetrics } from "./metrics.server";

const VIEW: RoleRequestView = {
	id: 42,
	status: "open",
	deviceId: "00000000-0000-4000-8000-000000000001",
	deviceName: "nina-ipad",
	device: {
		id: "00000000-0000-4000-8000-000000000001",
		name: "nina-ipad",
		label: "nina-ipad",
		role: null,
		roleEndsAt: null,
		roleFallback: null,
		lastSite: "sofia",
		lastSeenAt: null,
		ownerName: null,
	},
	requesterName: "Nina",
	requesterHasEmail: true,
	newcomer: false,
	fromRole: null,
	role: "storage",
	reason: "family photos",
	endsAt: "2027-01-04T10:00:00.000Z",
	askedAt: "2026-12-28T10:00:00.000Z",
	decidedAt: null,
	decidedBy: null,
	approvedRole: null,
	approvedEndsAt: null,
	note: null,
};

const SMTP = {
	host: "mailserver.mailserver.svc.cluster.local",
	port: 587,
	tlsServername: "mail.viktorbarzin.me",
	user: "noreply@viktorbarzin.me",
	password: "pw",
};

function recordingMailer(fail?: Error) {
	const sent: Mail[] = [];
	const mailer: Mailer = {
		async send(mail) {
			if (fail) throw fail;
			sent.push(mail);
		},
	};
	return { sent, mailer };
}

async function mailCount(kind: string, outcome: string): Promise<number> {
	const metric = await wifiMetrics().mail.get();
	return (
		metric.values.find(
			(v) => v.labels.kind === kind && v.labels.outcome === outcome,
		)?.value ?? 0
	);
}

describe("the mails", () => {
	test("US9.1 request.email-admins: the admins' mail names the person, device, both roles, reason, end date and the link to decide", () => {
		const mail = requestMadeMail(
			VIEW,
			"https://devices.example/admin/requests#request-42",
		);
		expect(mail.subject).toBe(
			"Role request: Nina asks for storage on nina-ipad",
		);
		expect(mail.text).toContain("Person: Nina");
		expect(mail.text).toContain("Device: nina-ipad");
		expect(mail.text).toContain("Current role: guest");
		expect(mail.text).toContain("Asked for: storage");
		expect(mail.text).toContain("Reason: family photos");
		expect(mail.text).toContain("End date: Mon 4 Jan 2027, 10:00 UTC");
		expect(mail.text).toContain(
			"Decide it here: https://devices.example/admin/requests#request-42",
		);
		expect(mail.text).not.toContain("—");
		const open = requestMadeMail(
			{ ...VIEW, endsAt: null, reason: null, newcomer: true },
			"x",
		);
		expect(open.text).toContain("End date: no end date");
		expect(open.text).toContain("not let into the registry yet");
	});

	test("US9.2 request.email-requester: the approval mail gives the approved role and end date", () => {
		const mail = requestDecidedMail(
			{
				...VIEW,
				status: "approved",
				approvedRole: "media",
				approvedEndsAt: "2027-01-01T10:00:00.000Z",
				device: VIEW.device && { ...VIEW.device, roleFallback: "iot" },
			},
			"https://devices.example/devices",
		);
		expect(mail.subject).toBe("Your role request for nina-ipad: approved");
		expect(mail.text).toContain("The admin gave it media instead.");
		expect(mail.text).toContain(
			"until Fri 1 Jan 2027, 10:00 UTC. Then it goes back to iot.",
		);
		expect(mail.text).toContain("https://devices.example/devices");
	});

	test("US9.3 request.email-requester: the refusal mail carries the note", () => {
		const mail = requestDecidedMail(
			{ ...VIEW, status: "refused", note: "storage is enough" },
			"/devices",
		);
		expect(mail.subject).toBe("Your role request for nina-ipad: refused");
		expect(mail.text).toContain("Note from the admin: storage is enough");
		expect(mail.text).toContain("You can ask again.");
	});
});

describe("sending", () => {
	test("R15: STARTTLS on 587, the certificate name for the in-cluster host, short timeouts", () => {
		expect(smtpTransportOptions(SMTP)).toMatchObject({
			host: SMTP.host,
			port: 587,
			secure: false,
			requireTLS: true,
			tls: { servername: "mail.viktorbarzin.me" },
			auth: { user: SMTP.user, pass: "pw" },
			connectionTimeout: 15_000,
			greetingTimeout: 15_000,
			socketTimeout: 30_000,
		});
	});

	test("the mailer sends as the app from the noreply account and fails on a refused address", async () => {
		const calls: unknown[] = [];
		let rejected: string[] = [];
		const mailer = createMailer(SMTP, {
			transport: () => ({
				async sendMail(mail) {
					calls.push(mail);
					return { rejected };
				},
			}),
		});
		await mailer.send({ to: ["a@example.com"], subject: "s", text: "t" });
		expect(calls).toEqual([
			{
				from: "Devices <noreply@viktorbarzin.me>",
				to: ["a@example.com"],
				subject: "s",
				text: "t",
			},
		]);
		rejected = ["a@example.com"];
		await expect(
			mailer.send({ to: ["a@example.com"], subject: "s", text: "t" }),
		).rejects.toThrow("refused a@example.com");
	});

	test("without a mail server, mail goes to the outbox file, or is skipped", async () => {
		const dir = await mkdtemp(join(tmpdir(), "wifi-outbox-"));
		try {
			const outbox = join(dir, "outbox.jsonl");
			const mailer = createMailer(null, { outbox });
			await mailer.send({ to: ["a@example.com"], subject: "one", text: "1" });
			await mailer.send({ to: ["b@example.com"], subject: "two", text: "2" });
			const lines = (await readFile(outbox, "utf8")).trim().split("\n");
			expect(lines.map((l) => JSON.parse(l).subject)).toEqual(["one", "two"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
		await expect(
			createMailer(null).send({ to: [], subject: "", text: "" }),
		).rejects.toBeInstanceOf(MailSkipped);
	});
});

describe("the notifier", () => {
	test("US9.1 request.email-admins: a new request goes to every admin, with the link to its card", async () => {
		const { sent, mailer } = recordingMailer();
		const before = await mailCount("request_made", "sent");
		const notifier = createRequestNotifier({
			mailer,
			adminEmails: ["boss@example.com", "other@example.com"],
			origin: "https://devices.example/",
		});
		notifier.requestMade(VIEW);
		await notifier.settled();
		expect(sent.map((m) => m.to)).toEqual([
			["boss@example.com", "other@example.com"],
		]);
		expect(sent[0]?.text).toContain(
			"https://devices.example/admin/requests#request-42",
		);
		expect(await mailCount("request_made", "sent")).toBe(before + 1);
	});

	test("request.email-requester: the decision goes to the requester; with no address nothing is sent", async () => {
		const { sent, mailer } = recordingMailer();
		const before = await mailCount("request_decided", "skipped");
		const notifier = createRequestNotifier({
			mailer,
			adminEmails: [],
			origin: null,
		});
		notifier.requestDecided({ ...VIEW, status: "refused" }, "nina@example.com");
		notifier.requestDecided({ ...VIEW, status: "refused" }, null);
		await notifier.settled();
		expect(
			sent.map((m) => [m.to, m.text.includes("Your devices: /devices")]),
		).toEqual([[["nina@example.com"], true]]);
		expect(await mailCount("request_decided", "skipped")).toBe(before + 1);
	});

	test("a failed send is counted and never thrown to the caller", async () => {
		const { mailer } = recordingMailer(new Error("connection refused"));
		const before = await mailCount("request_made", "failed");
		const notifier = createRequestNotifier({
			mailer,
			adminEmails: ["boss@example.com"],
			origin: null,
		});
		expect(() => notifier.requestMade(VIEW)).not.toThrow();
		await notifier.settled();
		expect(await mailCount("request_made", "failed")).toBe(before + 1);
	});

	test("no admin addresses: nothing is sent and it is counted as skipped", async () => {
		const { sent, mailer } = recordingMailer();
		const before = await mailCount("request_made", "skipped");
		const notifier = createRequestNotifier({
			mailer,
			adminEmails: [],
			origin: null,
		});
		notifier.requestMade(VIEW);
		await notifier.settled();
		expect(sent).toEqual([]);
		expect(await mailCount("request_made", "skipped")).toBe(before + 1);
	});
});
