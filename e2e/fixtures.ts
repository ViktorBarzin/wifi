import type { Browser, Page } from "@playwright/test";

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
