import { type Browser, expect, type Page, test } from "@playwright/test";

import { app } from "../src/app.config";
import {
	addDevice,
	addUser,
	askFor,
	clearMail,
	collectErrors,
	deviceIdOf,
	type EndChoice,
	endDatePassed,
	endDay,
	openDevice,
	readMail,
	type SentMail,
	signedInPage,
} from "./fixtures";

/**
 * Role requests (spec US9) through the real UI and the mail outbox: one test
 * per acceptance scenario, named by its spec ID. The admin mail goes to
 * ADMIN_EMAILS (boss@example.com in e2e/stack.ts); the requester's to the
 * email of their account, which the mock provider sets to their username.
 */

const ADMINS = ["boss@example.com"];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The mails whose subject contains `subject`, once at least one has arrived. */
async function mailAbout(subject: string): Promise<SentMail[]> {
	await expect
		.poll(async () =>
			(await readMail()).filter((m) => m.subject.includes(subject)),
		)
		.not.toHaveLength(0);
	return (await readMail()).filter((m) => m.subject.includes(subject));
}

/** The person's open request on /request: its id, from its timeline. */
async function openRequestId(page: Page): Promise<number> {
	await page.goto("/request");
	const open = page
		.getByTestId("my-requests")
		.locator('[data-testid="request-timeline"][data-status="open"]');
	await expect(open).toHaveCount(1);
	return Number(await open.getAttribute("data-request-id"));
}

/**
 * A member on a new London device that nobody owns asks for `role`: the
 * member's page on the device, the device id and the request id.
 */
async function memberAsks(
	browser: Browser,
	opts: {
		user: string;
		mac: string;
		ip: string;
		hostname: string;
		role: string;
		end: EndChoice;
		reason?: string;
	},
): Promise<{ page: Page; deviceId: string; requestId: number }> {
	await addDevice(opts.mac, opts.ip, opts.hostname);
	await addUser(opts.user, [app.usersGroup]);
	const page = await signedInPage(browser, opts.user, "/", opts.ip);
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	const deviceId = await deviceIdOf(opts.mac);
	await askFor(page, {
		deviceId,
		role: opts.role,
		end: opts.end,
		reason: opts.reason,
	});
	return { page, deviceId, requestId: await openRequestId(page) };
}

async function adminOn(
	browser: Browser,
	username: string,
	path: string,
): Promise<Page> {
	await addUser(username, [app.adminsGroup]);
	return signedInPage(browser, username, path);
}

test("US9.1 request.one-role-one-device: a member on a guest device asks for storage for 1 week with a reason; it shows as waiting and the admins get an email with a link", async ({
	browser,
	baseURL,
}) => {
	await clearMail();
	await addDevice("aa:00:00:00:40:01", "192.168.8.161", "nina-ipad");
	await addUser("nina@example.com", [app.usersGroup]);
	const nina = await signedInPage(
		browser,
		"nina@example.com",
		"/",
		"192.168.8.161",
	);
	const errors = collectErrors(nina);
	const deviceId = await deviceIdOf("aa:00:00:00:40:01");
	await expect(nina.getByTestId("device-role")).toHaveText("guest");
	await expect(
		nina.getByRole("link", { name: "Ask for another role" }),
	).toHaveAttribute("href", `/request?device=${deviceId}`);

	const asked = Date.now();
	await askFor(nina, {
		deviceId,
		role: "storage",
		end: "1 week",
		reason: "Family photos for the trip",
	});
	// The sent form clears, so a second click cannot re-send the same ask.
	const form = nina.getByTestId("request-form");
	await expect(
		form.getByTestId("role-choice").locator("input:checked"),
	).toHaveCount(0);
	await expect(
		form.getByRole("button", { name: "Replace the request" }),
	).toBeDisabled();
	const week = endDay(new Date(asked + 7 * DAY_MS));
	const mine = nina
		.getByTestId("my-requests")
		.locator('[data-testid="request-timeline"][data-status="open"]');
	await expect(mine).toHaveCount(1);
	await expect(mine).toContainText(
		`for aa:00:00:00:40:01 ("nina-ipad") until ${week}`,
	);
	await expect(mine).toContainText("Waiting for an admin");
	await expect(mine).toContainText('"Family photos for the trip"');
	const id = Number(await mine.getAttribute("data-request-id"));

	await nina.goto("/");
	const card = nina.getByTestId("open-request");
	await expect(card).toContainText("Your request");
	await expect(card).toContainText("Waiting for an admin");
	await expect(nina.getByTestId("device-role")).toHaveText("guest");

	const [mail, ...more] = await mailAbout(
		'Role request: nina@example.com asks for storage on aa:00:00:00:40:01 ("nina-ipad")',
	);
	expect(more).toEqual([]);
	expect(mail?.to).toEqual(ADMINS);
	expect(mail?.text).toContain("Current role: guest");
	expect(mail?.text).toContain("Asked for: storage");
	expect(mail?.text).toContain("Reason: Family photos for the trip");
	expect(mail?.text).not.toContain("no end date");
	const link = `${baseURL}/admin/requests#request-${id}`;
	expect(mail?.text).toContain(link);

	const admin = await adminOn(browser, "decider1@example.com", "/");
	await admin.goto(link);
	const target = admin.locator(`#request-${id}`);
	await expect(target).toBeVisible();
	await expect(target).toContainText(
		'nina@example.com asked for storage on aa:00:00:00:40:01 ("nina-ipad")',
	);
	await expect(target.getByTestId("request-reason")).toHaveText(
		"Family photos for the trip",
	);
	await expect(target.getByTestId("asked-end")).toHaveText(`until ${week}`);
	expect(errors).toEqual([]);
});

test("US9.2 request.approve-applies: an admin shortens the end date and approves; the device has the role until then, then guest, and the requester gets an email", async ({
	browser,
	baseURL,
}) => {
	await clearMail();
	const { page, requestId } = await memberAsks(browser, {
		user: "ana@example.com",
		mac: "aa:00:00:00:40:02",
		ip: "192.168.8.162",
		hostname: "ana-laptop",
		role: "storage",
		end: "1 week",
		reason: "Tax papers",
	});
	const admin = await adminOn(
		browser,
		"decider2@example.com",
		"/admin/requests",
	);
	const errors = collectErrors(admin);
	const card = admin.locator(`#request-${requestId}`);
	await card.getByRole("button", { name: "Change, then approve" }).click();
	const changed = Date.now();
	await card
		.getByTestId("end-date-picker")
		.getByText("1 day", { exact: true })
		.click();
	await card.getByLabel("Note to ana@example.com").fill("One day is enough");
	await card.getByRole("button", { name: "Approve with changes" }).click();
	await expect(card).toHaveCount(0);
	const day = endDay(new Date(changed + DAY_MS));
	const decided = admin.locator(
		`[data-testid="decided-request"][data-request-id="${requestId}"]`,
	);
	await expect(decided).toHaveAttribute("data-status", "approved");
	await expect(decided).toContainText(
		`Approved as storage until ${day}, changed from the request.`,
	);

	// The role is the device's, so it holds at every house.
	await page.goto("/");
	await expect(page.getByTestId("device-role")).toHaveText("storage");
	await expect(
		page.getByTestId("this-device").getByTestId("temporary-role"),
	).toHaveText(`storage until ${day}, then guest`);
	await page.goto("/devices");
	await expect(page.getByTestId("my-device")).toHaveCount(1);
	await expect(page.getByTestId("my-device-role")).toHaveText("storage");
	await expect(page.getByTestId("end-date-note")).toHaveText(
		`storage until ${day}, then guest`,
	);
	const past = page
		.getByTestId("past-requests")
		.locator('[data-testid="request-status"][data-status="approved"]');
	await expect(past).toContainText(`storage until ${day}`);
	await expect(past).toContainText("One day is enough");

	await admin.goto("/admin");
	await expect(
		admin
			.locator('[data-mac="aa:00:00:00:40:02"]')
			.getByTestId("flag-temporary"),
	).toHaveText(`until ${day}`);
	const detail = await openDevice(admin, "aa:00:00:00:40:02");
	await expect(admin.getByLabel("Role of aa:00:00:00:40:02")).toHaveValue(
		"storage",
	);
	await expect(detail.getByTestId("role-note")).toHaveText(
		`Temporary: storage until ${day}, then back to guest. Changing the role here cancels the end date.`,
	);

	const [mail, ...more] = await mailAbout(
		'Your role request for aa:00:00:00:40:02 ("ana-laptop"): approved',
	);
	expect(more).toEqual([]);
	expect(mail?.to).toEqual(["ana@example.com"]);
	expect(mail?.text).toContain(
		'Your request for storage on aa:00:00:00:40:02 ("ana-laptop") was approved.',
	);
	expect(mail?.text).toContain("Then it goes back to guest.");
	expect(mail?.text).toContain("Note from the admin: One day is enough");
	expect(mail?.text).toContain(`${baseURL}/devices`);
	expect(errors).toEqual([]);
});

test("US9.3 request.admin-decides: an admin refuses with a note; the device keeps its role, the requester sees the note and gets it by email, and may ask again", async ({
	browser,
}) => {
	await clearMail();
	const { page, deviceId, requestId } = await memberAsks(browser, {
		user: "rex@example.com",
		mac: "aa:00:00:00:40:03",
		ip: "192.168.8.163",
		hostname: "rex-phone",
		role: "infra-k8s",
		end: "No end",
		reason: "I want to look around",
	});
	const admin = await adminOn(
		browser,
		"decider3@example.com",
		"/admin/requests",
	);
	const card = admin.locator(`#request-${requestId}`);
	await expect(card.getByTestId("asked-end")).toHaveText("no end date");
	await card.getByRole("button", { name: "Refuse" }).click();
	await card
		.getByLabel("Note to rex@example.com")
		.fill("Ask Viktor for a tour instead");
	await card.getByRole("button", { name: "Refuse request" }).click();
	await expect(card).toHaveCount(0);
	await expect(
		admin.locator(
			`[data-testid="decided-request"][data-request-id="${requestId}"]`,
		),
	).toHaveAttribute("data-status", "refused");

	await page.goto("/");
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	await expect(page.getByTestId("open-request")).toHaveCount(0);
	await page.goto("/request");
	const refused = page
		.getByTestId("my-requests")
		.locator(
			`[data-testid="request-timeline"][data-request-id="${requestId}"]`,
		);
	await expect(refused).toHaveAttribute("data-status", "refused");
	await expect(refused).toContainText("Refused");
	await expect(refused).toContainText('"Ask Viktor for a tour instead"');

	const [mail] = await mailAbout(
		'Your role request for aa:00:00:00:40:03 ("rex-phone"): refused',
	);
	expect(mail?.to).toEqual(["rex@example.com"]);
	expect(mail?.text).toContain("The device keeps its role. You can ask again.");
	expect(mail?.text).toContain(
		"Note from the admin: Ask Viktor for a tour instead",
	);

	// Ask again: the form opens on the same device and role.
	await page
		.getByTestId("my-requests")
		.locator('[data-testid="request-status"]')
		.filter({
			has: page.locator(
				`[data-testid="request-timeline"][data-request-id="${requestId}"]`,
			),
		})
		.getByRole("link", { name: "Ask again" })
		.click();
	await expect(page).toHaveURL(
		new RegExp(`/request\\?device=${deviceId}&role=infra-k8s$`),
	);
	const form = page.getByTestId("request-form");
	await expect(
		form.getByTestId("role-choice").locator('input[value="infra-k8s"]'),
	).toBeChecked();
	await form.getByRole("button", { name: "Send request" }).click();
	await expect(page.getByTestId("request-sent")).toContainText(
		'Sent: infra-k8s for aa:00:00:00:40:03 ("rex-phone")',
	);
	await expect(
		page
			.getByTestId("my-requests")
			.locator('[data-testid="request-timeline"][data-status="open"]'),
	).toHaveCount(1);
});

test("US9.4 request.one-open-per-device: a second request for the device replaces the open one", async ({
	browser,
}) => {
	await clearMail();
	const { page, deviceId, requestId } = await memberAsks(browser, {
		user: "max@example.com",
		mac: "aa:00:00:00:40:04",
		ip: "192.168.8.164",
		hostname: "max-tv",
		role: "storage",
		end: "1 week",
	});
	await page.goto(`/request?device=${deviceId}`);
	await expect(page.getByTestId("replaces")).toContainText(
		"This replaces your open request: storage until",
	);
	await expect(
		page.getByRole("button", { name: "Replace the request" }),
	).toBeVisible();
	await askFor(page, { deviceId, role: "media", end: "No end" });

	const mine = page.getByTestId("my-requests");
	await expect(
		mine.locator(
			`[data-testid="request-timeline"][data-request-id="${requestId}"]`,
		),
	).toHaveAttribute("data-status", "replaced");
	const open = mine.locator(
		'[data-testid="request-timeline"][data-status="open"]',
	);
	await expect(open).toHaveCount(1);
	await expect(open).toContainText(
		'for aa:00:00:00:40:04 ("max-tv") with no end date',
	);
	await expect(open.getByTestId("role-badge").first()).toHaveText("media");

	const admin = await adminOn(
		browser,
		"decider4@example.com",
		"/admin/requests",
	);
	const cards = admin
		.getByTestId("request-card")
		.filter({ hasText: "aa:00:00:00:40:04" });
	await expect(cards).toHaveCount(1);
	await expect(cards).toContainText(
		'max@example.com asked for media on aa:00:00:00:40:04 ("max-tv")',
	);
	await expect
		.poll(async () =>
			(await readMail())
				.filter((m) => m.subject.startsWith("Role request: max@example.com"))
				.map((m) => m.subject),
		)
		.toEqual([
			'Role request: max@example.com asks for storage on aa:00:00:00:40:04 ("max-tv")',
			'Role request: max@example.com asks for media on aa:00:00:00:40:04 ("max-tv")',
		]);
});

test("US9.5 role.end-date: approved with an end date, the device has the role until then and says it goes back to the role it had at approval", async ({
	browser,
}) => {
	// The fallback itself, when the date passes, is the role expiry loop's:
	// role-expiry.server.test.ts and requests.server.test.ts cover it.
	const { page, requestId } = await memberAsks(browser, {
		user: "eve@example.com",
		mac: "aa:00:00:00:40:05",
		ip: "192.168.8.165",
		hostname: "eve-ipad",
		role: "infra-ha",
		end: "1 day",
	});
	// The member gives it their own role first, so the fallback is storage.
	await page.goto("/");
	await page
		.getByRole("button", { name: "Give this device my role (storage)" })
		.click();
	await expect(page.getByTestId("device-role")).toHaveText("storage");

	const admin = await adminOn(
		browser,
		"decider5@example.com",
		"/admin/requests",
	);
	const card = admin.locator(`#request-${requestId}`);
	await card.getByRole("button", { name: "Approve as asked" }).click();
	await expect(card).toHaveCount(0);
	await page.reload();
	await expect(page.getByTestId("device-role")).toHaveText("infra-ha");
	await expect(
		page.getByTestId("this-device").getByTestId("temporary-role"),
	).toContainText(", then storage");
});

test("role.end-date: asking for another role for a temporary device says it goes back to the device's own fallback, not its role now", async ({
	browser,
}) => {
	const { page, deviceId, requestId } = await memberAsks(browser, {
		user: "lea@example.com",
		mac: "aa:00:00:00:40:08",
		ip: "192.168.8.168",
		hostname: "lea-ipad",
		role: "storage",
		end: "1 week",
	});
	const admin = await adminOn(
		browser,
		"decider8@example.com",
		"/admin/requests",
	);
	const card = admin.locator(`#request-${requestId}`);
	await card.getByRole("button", { name: "Approve as asked" }).click();
	await expect(card).toHaveCount(0);

	// Storage until next week, then guest; now Lea asks for admin for a day.
	await page.goto(`/request?device=${deviceId}`);
	const form = page.getByTestId("request-form");
	const option = form.locator(
		`[data-testid="device-option"][data-device-id="${deviceId}"]`,
	);
	await expect(option.locator("input")).toBeChecked();
	await expect(option.getByTestId("temporary-role")).toContainText(
		", then guest",
	);
	await form
		.getByTestId("role-choice")
		.locator('label[data-role="admin"]')
		.click();
	await form
		.getByTestId("end-date-picker")
		.getByText("1 day", { exact: true })
		.click();
	const after = page.getByTestId("after-text");
	await expect(after).toContainText("Goes back to guest on");
	await expect(after).not.toContainText("storage");
});

test("US9.6 role.hand-change-cancels-end: an admin's hand change of a temporary role cancels its end date", async ({
	browser,
}) => {
	const { page, requestId } = await memberAsks(browser, {
		user: "ivo@example.com",
		mac: "aa:00:00:00:40:06",
		ip: "192.168.8.166",
		hostname: "ivo-laptop",
		role: "storage",
		end: "1 week",
	});
	const admin = await adminOn(
		browser,
		"decider6@example.com",
		"/admin/requests",
	);
	const card = admin.locator(`#request-${requestId}`);
	await card.getByRole("button", { name: "Approve as asked" }).click();
	await expect(card).toHaveCount(0);

	await admin.goto("/admin");
	const row = admin.locator('[data-mac="aa:00:00:00:40:06"]');
	await expect(row.getByTestId("flag-temporary")).toBeVisible();
	const detail = await openDevice(admin, "aa:00:00:00:40:06");
	await expect(detail.getByTestId("role-note")).toContainText(
		"Changing the role here cancels the end date.",
	);
	await admin.getByLabel("Role of aa:00:00:00:40:06").selectOption("media");
	await expect(admin.getByLabel("Role of aa:00:00:00:40:06")).toHaveValue(
		"media",
	);
	await expect(row.getByTestId("flag-temporary")).toHaveCount(0);
	await expect(detail.getByTestId("role-note")).not.toContainText("Temporary");

	await page.goto("/");
	await expect(page.getByTestId("device-role")).toHaveText("media");
	await expect(
		page.getByTestId("this-device").getByTestId("temporary-role"),
	).toHaveCount(0);
	// No end date is left for the expiry loop to act on.
	await expect(endDatePassed("aa:00:00:00:40:06")).rejects.toThrow("409");
});

test("US9.7 request.newcomer-admitted: someone not let in asks for a role for the device they use; approving lets them in, records them as a person and gives the device the role", async ({
	browser,
}) => {
	await clearMail();
	await addDevice("aa:00:00:00:40:07", "192.168.8.167", "teo-phone");
	await addUser("teo@example.com", []);
	const teo = await signedInPage(
		browser,
		"teo@example.com",
		"/",
		"192.168.8.167",
	);
	const errors = collectErrors(teo);
	await expect(
		teo.getByRole("link", { name: "My devices", exact: true }),
	).toHaveCount(0);
	const newcomer = teo.getByTestId("newcomer");
	await expect(newcomer).toContainText("You are not let in yet");
	await newcomer.getByRole("link", { name: "Ask for a role" }).click();
	await expect(teo.getByRole("main")).toContainText(
		"You are signed in but not let in yet",
	);
	const deviceId = await deviceIdOf("aa:00:00:00:40:07");
	await expect(teo.getByTestId("device-option")).toHaveCount(1);
	await askFor(teo, { deviceId, role: "storage", end: "No end" });
	const requestId = await openRequestId(teo);

	const [mail] = await mailAbout(
		'Role request: teo@example.com asks for storage on aa:00:00:00:40:07 ("teo-phone")',
	);
	expect(mail?.text).toContain(
		"teo@example.com is not let into the registry yet. Approving this request lets them in.",
	);

	const admin = await adminOn(
		browser,
		"decider7@example.com",
		"/admin/requests",
	);
	// Decided on the card, so not also listed as waiting to be let in.
	await expect(
		admin
			.getByTestId("sign-ins")
			.getByTestId("access-request")
			.filter({ hasText: "teo@example.com" }),
	).toHaveCount(0);
	const card = admin.locator(`#request-${requestId}`);
	await expect(card.getByTestId("newcomer")).toHaveText("Newcomer");
	await expect(card.getByTestId("newcomer-note")).toContainText(
		"Approving also lets teo@example.com in.",
	);
	await card.getByRole("button", { name: "Approve as asked" }).click();
	await expect(card).toHaveCount(0);

	await teo.goto("/");
	await expect(
		teo.getByRole("link", { name: "My devices", exact: true }),
	).toBeVisible();
	await expect(teo.getByTestId("newcomer")).toHaveCount(0);
	await expect(teo.getByTestId("device-role")).toHaveText("storage");
	await expect(teo.getByTestId("device-owner")).toHaveText("teo@example.com");

	await admin.goto("/admin/people");
	await expect(
		admin.locator('[data-testid="person"][data-name="teo@example.com"]'),
	).toContainText("owns 1 device");
	expect(errors).toEqual([]);
});
