import {
	type Browser,
	expect,
	type Locator,
	type Page,
} from "@playwright/test";

const control = `http://127.0.0.1:${process.env.E2E_CONTROL_PORT}`;

export async function call(
	path: string,
	body: Record<string, unknown> = {},
): Promise<unknown> {
	const res = await fetch(`${control}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok)
		throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
	return res.json();
}

export async function addUser(
	username: string,
	groups: string[],
): Promise<void> {
	await call("/user", { username, groups });
}

/** Errors a page logs; a server-only module in the client bundle shows up here. */
export function collectErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (err) => errors.push(err.message));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(msg.text());
	});
	return errors;
}

/** A device the router reported. */
export async function addDevice(
	mac: string,
	ip: string,
	hostname: string,
): Promise<void> {
	await call("/device", { mac, ip, hostname });
}

/** A port check result for `mac` at `ip`, as a check pass records it. */
export async function portCheck(
	mac: string,
	ip: string,
	open: {
		port: number;
		scheme: "http" | "https" | null;
		title: string | null;
	}[],
	minutesAgo = 5,
): Promise<void> {
	await call("/port-check", { mac, ip, open, minutesAgo });
}

/**
 * A fresh browser context whose requests come from `ip`, as the London
 * proxy says in X-Real-IP; no address when `ip` is null.
 */
export async function pageFrom(
	browser: Browser,
	ip: string | null,
): Promise<Page> {
	const context = await browser.newContext(
		ip === null ? {} : { extraHTTPHeaders: { "x-real-ip": ip } },
	);
	return context.newPage();
}

/** A fresh browser context signed in as `username` through the mock provider. */
export async function signedInPage(
	browser: Browser,
	username: string,
	path = "/",
	ip: string | null = null,
): Promise<Page> {
	const page = await pageFrom(browser, ip);
	await call("/login-as", { username });
	await page.goto(`/api/auth/start?return=${encodeURIComponent(path)}`);
	return page;
}

/** A merge suggestion that `mac`'s device is `target`'s, as the suggestion pass writes it. */
export async function suggestMerge(
	mac: string,
	target: string,
	evidence: string,
): Promise<void> {
	await call("/suggest", { mac, target, evidence });
}

/** Claim, from a page on the device, the device that page is on. */
export async function claimFrom(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Claim this device as mine" }).click();
	await page.getByText("This device is yours.").waitFor();
}

/** A mail the app sent, as the test outbox (MAIL_OUTBOX) holds it. */
export interface SentMail {
	to: string[];
	subject: string;
	text: string;
}

/** Every mail sent since the last clearMail(), oldest first. */
export async function readMail(): Promise<SentMail[]> {
	return (await call("/mail")) as SentMail[];
}

export async function clearMail(): Promise<void> {
	await call("/mail-clear");
}

/** A network the address inventory lists, as the network read stores it. */
export interface SeedNetwork {
	id: number;
	/** phpIPAM section name; null for the tailnet (root section). */
	siteName: string | null;
	cidr: string;
	kind:
		| "home"
		| "guest"
		| "iot"
		| "management"
		| "servers"
		| "cameras"
		| "tailnet";
	vlan: number | null;
	description?: string;
}

/**
 * Replace the networks the last read of the address inventory left, read at
 * `readAt`; with `error`, the read after that failed (access.networks-from-inventory).
 */
export async function seedNetworks(
	rows: SeedNetwork[],
	opts: { readAt?: string; error?: string | null } = {},
): Promise<void> {
	await call("/site-networks", {
		rows,
		readAt: opts.readAt ?? new Date().toISOString(),
		error: opts.error ?? null,
	});
}

/** An end date's day as the app writes it: "3 Jan", with the year when it is not this year. */
export function endDay(at: Date, now: Date = new Date()): string {
	const months = [
		"Jan",
		"Feb",
		"Mar",
		"Apr",
		"May",
		"Jun",
		"Jul",
		"Aug",
		"Sep",
		"Oct",
		"Nov",
		"Dec",
	];
	const day = `${at.getUTCDate()} ${months[at.getUTCMonth()]}`;
	return at.getUTCFullYear() === now.getUTCFullYear()
		? day
		: `${day} ${at.getUTCFullYear()}`;
}

export type EndChoice = "No end" | "1 day" | "1 week" | "1 month";

/**
 * Ask for a role on /request: pick the device (by its id; the form's first
 * device when omitted), the role, how long and a reason, then send.
 */
export async function askFor(
	page: Page,
	opts: {
		deviceId?: string;
		role: string;
		end?: EndChoice;
		reason?: string;
	},
): Promise<void> {
	const search = opts.deviceId ? `?device=${opts.deviceId}` : "";
	await page.goto(`/request${search}`);
	const form = page.getByTestId("request-form");
	if (opts.deviceId)
		await expect(
			form.locator(
				`[data-testid="device-option"][data-device-id="${opts.deviceId}"] input`,
			),
		).toBeChecked();
	await form
		.getByTestId("role-choice")
		.locator(`label[data-role="${opts.role}"]`)
		.click();
	await form
		.getByTestId("end-date-picker")
		.getByText(opts.end ?? "No end", { exact: true })
		.click();
	if (opts.reason !== undefined)
		await form.getByLabel("Reason").fill(opts.reason);
	await form
		.getByRole("button", { name: /^(Send request|Replace the request)$/ })
		.click();
	await expect(page.getByTestId("request-sent")).toContainText(
		`Sent: ${opts.role} for`,
	);
}

/** The id of the Known device a page on that device shows as This device. */
export async function deviceIdOf(mac: string): Promise<string> {
	const { id } = (await call("/device-id", { mac })) as { id: string };
	return id;
}

/**
 * On /admin, open one device's details by its first MAC and return the
 * detail panel (beside the list on a wide screen).
 */
export async function openDevice(page: Page, mac: string): Promise<Locator> {
	const row = page.locator(`[data-testid="device-row"][data-mac="${mac}"]`);
	const id = await row.getAttribute("data-device-id");
	const button = row.getByRole("button").first();
	if ((await button.getAttribute("aria-expanded")) !== "true")
		await button.click();
	const detail = page.locator(
		`[data-testid="device-detail"][data-device-id="${id}"]`,
	);
	await expect(detail).toBeVisible();
	return detail;
}

/**
 * Move a device's role end date into the past, as if the date passed; the
 * role expiry loop (every 60 s) then gives it its fallback role.
 */
export async function endDatePassed(mac: string): Promise<void> {
	await call("/end-date-passed", { mac });
}

/** A device name an admin gave earlier, written straight to the registry. */
export async function nameDevice(mac: string, name: string): Promise<void> {
	await call("/name", { mac, name });
}

/** A time as the app writes it: "28 Dec, 14:32 UTC". */
export function whenText(iso: string): string {
	const d = new Date(iso);
	return `${endDay(d, d)}, ${d.toISOString().slice(11, 16)} UTC`;
}
