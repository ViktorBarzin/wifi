/**
 * Role request emails (request.email-admins, request.email-requester;
 * research R15): nodemailer to the homelab mail server as noreply, STARTTLS
 * required, the certificate checked against SMTP_TLS_SERVERNAME when the
 * host is the in-cluster Service (as the Jobs app does). One attempt per
 * mail.
 *
 * The notifier schedules each send and returns at once: a send that fails
 * is logged and counted (`wifi_mail_total`), and never fails the ask or the
 * decision. Without a mail server the mail is appended to MAIL_OUTBOX (dev
 * and e2e), or logged and counted as skipped.
 */
import { appendFile } from "node:fs/promises";
import { getLogger } from "@viktorbarzin/log";
import { createTransport, type SendMailOptions } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";

import { app } from "#/app.config";
import type { RoleRequestView } from "#/lib/registry";
import type { Role } from "#/lib/roles";
import type { SmtpSettings } from "./env.server";
import { wifiMetrics } from "./metrics.server";
import type { RequestNotifier } from "./requests.server";

const log = getLogger("wifi.mail");

export interface Mail {
	to: string[];
	subject: string;
	text: string;
}

export interface Mailer {
	send(mail: Mail): Promise<void>;
}

/** Thrown by a mailer with nowhere to send: counted as skipped, not failed. */
export class MailSkipped extends Error {}

export function smtpTransportOptions(s: SmtpSettings): SMTPTransport.Options {
	return {
		host: s.host,
		port: s.port,
		secure: s.port === 465,
		requireTLS: s.port !== 465,
		...(s.tlsServername ? { tls: { servername: s.tlsServername } } : {}),
		auth: { user: s.user, pass: s.password },
		connectionTimeout: 15_000,
		greetingTimeout: 15_000,
		socketTimeout: 30_000,
	};
}

/** The part of a nodemailer transport the mailer uses; tests pass their own. */
export interface MailTransport {
	sendMail(
		mail: SendMailOptions,
	): Promise<{ rejected: ReadonlyArray<string | { address: string }> }>;
}

/**
 * A mailer: through the mail server when `settings` is set; else to the
 * outbox file, one JSON line per mail; else it throws MailSkipped.
 */
export function createMailer(
	settings: SmtpSettings | null,
	opts: {
		outbox?: string | null;
		transport?: (options: SMTPTransport.Options) => MailTransport;
	} = {},
): Mailer {
	let transporter: MailTransport | null = null;
	return {
		async send(mail) {
			if (settings === null) {
				if (opts.outbox) {
					await appendFile(opts.outbox, `${JSON.stringify(mail)}\n`);
					return;
				}
				throw new MailSkipped("SMTP_HOST is not set");
			}
			transporter ??= (opts.transport ?? createTransport)(
				smtpTransportOptions(settings),
			);
			const info = await transporter.sendMail({
				from: `${app.displayName} <${settings.user}>`,
				to: mail.to,
				subject: mail.subject,
				text: mail.text,
			});
			if (info.rejected.length > 0)
				throw new Error(
					`the mail server refused ${info.rejected.map((r) => (typeof r === "string" ? r : r.address)).join(", ")}`,
				);
		},
	};
}

const roleName = (role: Role | null) => role ?? "guest";

/** A date and time people read the same in both houses: "Mon 4 Jan 2027, 10:00 UTC". */
export function mailDate(iso: string): string {
	const d = new Date(iso);
	const part = (options: Intl.DateTimeFormatOptions) =>
		d.toLocaleString("en-GB", { ...options, timeZone: "UTC" });
	const time = part({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	return `${part({ weekday: "short" })} ${d.getUTCDate()} ${part({ month: "short" })} ${d.getUTCFullYear()}, ${time} UTC`;
}

function deviceLabel(view: RoleRequestView): string {
	return view.device?.label ?? view.deviceName;
}

/** The admins' mail for a new request; `to` is left for the notifier. */
export function requestMadeMail(view: RoleRequestView, link: string): Mail {
	const device = deviceLabel(view);
	const lines = [
		`${view.requesterName} asks for a role on a device.`,
		"",
		`Person: ${view.requesterName}`,
		`Device: ${device}`,
		`Current role: ${roleName(view.fromRole)}`,
		`Asked for: ${view.role}`,
		`Reason: ${view.reason ?? "none given"}`,
		`End date: ${view.endsAt === null ? "no end date" : mailDate(view.endsAt)}`,
	];
	if (view.newcomer)
		lines.push(
			"",
			`${view.requesterName} is not let into the registry yet. Approving this request lets them in.`,
		);
	lines.push("", `Decide it here: ${link}`);
	return {
		to: [],
		subject: `Role request: ${view.requesterName} asks for ${view.role} on ${device}`,
		text: `${lines.join("\n")}\n`,
	};
}

/** The requester's mail once an admin decided; `to` is left for the notifier. */
export function requestDecidedMail(view: RoleRequestView, link: string): Mail {
	const device = deviceLabel(view);
	const lines: string[] = [];
	let outcome: string;
	if (view.status === "approved") {
		outcome = "approved";
		const role = view.approvedRole ?? view.role;
		lines.push(`Your request for ${view.role} on ${device} was approved.`);
		if (role !== view.role) lines.push(`The admin gave it ${role} instead.`);
		lines.push(
			view.approvedEndsAt === null
				? `${device} now has the ${role} role, with no end date.`
				: `${device} has the ${role} role until ${mailDate(view.approvedEndsAt)}. Then it goes back to ${roleName(view.device?.roleFallback ?? null)}.`,
		);
	} else {
		outcome = "refused";
		lines.push(
			`Your request for ${view.role} on ${device} was refused. The device keeps its role. You can ask again.`,
		);
	}
	if (view.note !== null) lines.push("", `Note from the admin: ${view.note}`);
	lines.push("", `Your devices: ${link}`);
	return {
		to: [],
		subject: `Your role request for ${device}: ${outcome}`,
		text: `${lines.join("\n")}\n`,
	};
}

type MailKind = "request_made" | "request_decided";

/**
 * The notifier the request server functions use. Each send is scheduled
 * and its outcome counted; `settled()` resolves when every scheduled send
 * has finished (tests).
 */
export function createRequestNotifier(opts: {
	mailer: Mailer;
	adminEmails: readonly string[];
	/** The app's public origin for links; null gives relative links. */
	origin: string | null;
}): RequestNotifier & { settled(): Promise<void> } {
	const pending = new Set<Promise<void>>();
	const count = (kind: MailKind, outcome: "sent" | "failed" | "skipped") =>
		wifiMetrics().mail.inc({ kind, outcome });
	const origin = (opts.origin ?? "").replace(/\/+$/, "");
	const schedule = (kind: MailKind, mail: Mail, requestId: number) => {
		const send = opts.mailer
			.send(mail)
			.then(() => count(kind, "sent"))
			.catch((err: unknown) => {
				if (err instanceof MailSkipped) {
					log.warn("no mail server: email not sent", {
						kind,
						request_id: requestId,
					});
					count(kind, "skipped");
					return;
				}
				log.exception("email failed", err, { kind, request_id: requestId });
				count(kind, "failed");
			});
		const tracked = send.finally(() => pending.delete(tracked));
		pending.add(tracked);
	};
	return {
		requestMade(view) {
			if (opts.adminEmails.length === 0) {
				log.warn("ADMIN_EMAILS is empty: no admin hears of this request", {
					request_id: view.id,
				});
				count("request_made", "skipped");
				return;
			}
			const mail = requestMadeMail(
				view,
				`${origin}/admin/requests#request-${view.id}`,
			);
			schedule("request_made", { ...mail, to: [...opts.adminEmails] }, view.id);
		},
		requestDecided(view, email) {
			if (email === null) {
				count("request_decided", "skipped");
				return;
			}
			const mail = requestDecidedMail(view, `${origin}/devices`);
			schedule("request_decided", { ...mail, to: [email] }, view.id);
		},
		async settled() {
			while (pending.size > 0) await Promise.all([...pending]);
		},
	};
}
