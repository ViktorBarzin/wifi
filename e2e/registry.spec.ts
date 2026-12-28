import { expect, test } from "@playwright/test";

import { app } from "../src/app.config";
import {
	addDevice,
	addUser,
	call,
	claimFrom,
	collectErrors,
	openDevice,
	portCheck,
	signedInPage,
	suggestMerge,
} from "./fixtures";

/** Acceptance scenarios of specs/001-device-registry, one test per spec ID. */

test("edit.claim-unowned: a member claims the unowned device they are on, and nobody else can then", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:01", "192.168.8.131", "anca-ipad");
	await addUser("claimer@example.com", [app.usersGroup]);
	const page = await signedInPage(
		browser,
		"claimer@example.com",
		"/",
		"192.168.8.131",
	);
	const errors = collectErrors(page);
	await expect(page.getByTestId("device-owner")).toHaveText("nobody");
	await claimFrom(page);
	await expect(page.getByTestId("device-owner")).toHaveText(
		"claimer@example.com",
	);
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	await page.getByRole("link", { name: "My devices", exact: true }).click();
	await expect(page).toHaveURL(/\/devices$/);
	await expect(page.getByTestId("my-device")).toHaveCount(1);
	await expect(page.getByTestId("my-device")).toContainText("(this device)");
	await page.goto("/");

	await addUser("second@example.com", [app.usersGroup]);
	const other = await signedInPage(
		browser,
		"second@example.com",
		"/",
		"192.168.8.131",
	);
	await expect(other.getByTestId("device-owner")).toHaveText(
		"claimer@example.com",
	);
	await expect(
		other.getByRole("button", { name: "Claim this device as mine" }),
	).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("edit.own-role-self-service: at a Sofia address a member gives the device their role and becomes its owner", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:02", "192.168.1.132", "emil-laptop");
	await addUser("sofian@example.com", [app.usersGroup]);
	const page = await signedInPage(
		browser,
		"sofian@example.com",
		"/",
		"192.168.1.132",
	);
	const errors = collectErrors(page);
	await expect(page.getByTestId("device-site")).toHaveText("Sofia");
	await page
		.getByRole("button", { name: "Give this device my role (storage)" })
		.click();
	await expect(page.getByTestId("device-role")).toHaveText("storage");
	await expect(page.getByTestId("device-owner")).toHaveText(
		"sofian@example.com",
	);
	await page.reload();
	await expect(page.getByTestId("device-role")).toHaveText("storage");
	expect(errors).toEqual([]);
});

test("edit.owner-names-merges: an owner renames their devices, sees a taken name refused, and merges two of them", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:03", "192.168.8.133", "Pixel-7");
	await addDevice("aa:00:00:00:30:04", "192.168.1.134", "Pixel-7");
	await addUser("owner@example.com", [app.usersGroup]);
	const london = await signedInPage(
		browser,
		"owner@example.com",
		"/",
		"192.168.8.133",
	);
	const errors = collectErrors(london);
	await claimFrom(london);
	const sofia = await signedInPage(
		browser,
		"owner@example.com",
		"/",
		"192.168.1.134",
	);
	await claimFrom(sofia);
	await london.goto("/devices");
	await expect(london.getByTestId("my-device")).toHaveCount(2);

	const first = london
		.getByTestId("my-device")
		.filter({ hasText: "aa:00:00:00:30:03" });
	await london.getByLabel("Name of aa:00:00:00:30:03").fill("owner-pixel");
	await first.getByRole("button", { name: "Rename" }).click();
	await expect(first).toContainText("owner-pixel");
	await london.goto("/");
	await expect(london.getByTestId("device-name")).toHaveText("owner-pixel");
	await expect(london.getByTestId("device-calls")).toHaveText(
		"calls itself Pixel-7",
	);
	await london.goto("/devices");

	const second = london
		.getByTestId("my-device")
		.filter({ hasText: "aa:00:00:00:30:04" });
	await london.getByLabel("Name of aa:00:00:00:30:04").fill("owner-pixel");
	await second.getByRole("button", { name: "Rename" }).click();
	await expect(second.getByRole("alert")).toContainText(
		"another device's name",
	);
	await london.getByLabel("Name of aa:00:00:00:30:04").fill("router");
	await second.getByRole("button", { name: "Rename" }).click();
	await expect(second.getByRole("alert")).toContainText("reserved name");

	await suggestMerge(
		"aa:00:00:00:30:04",
		"aa:00:00:00:30:03",
		"announces the same hostname, Pixel-7",
	);
	await london.reload();
	const suggestion = london.getByTestId("suggestion");
	await expect(suggestion).toContainText("same hostname, Pixel-7");
	await suggestion.getByRole("button", { name: "Merge" }).click();
	await expect(london.getByTestId("suggestion")).toHaveCount(0);
	await expect(london.getByTestId("my-device")).toHaveCount(1);
	await expect(london.getByTestId("my-device")).toContainText(
		"aa:00:00:00:30:03, aa:00:00:00:30:04",
	);
	await expect(london.getByTestId("my-device")).toContainText("owner-pixel");
	expect(errors.filter((e) => !e.includes("409"))).toEqual([]);
});

test("merge.no-role-gain: a member's merge of two devices with different roles leaves no role", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:05", "192.168.8.135", "kindle");
	await addDevice("aa:00:00:00:30:06", "192.168.1.136", "kindle");
	await addUser("reader@example.com", [app.usersGroup]);
	const london = await signedInPage(
		browser,
		"reader@example.com",
		"/",
		"192.168.8.135",
	);
	await claimFrom(london);
	const sofia = await signedInPage(
		browser,
		"reader@example.com",
		"/",
		"192.168.1.136",
	);
	await claimFrom(sofia);
	// Roles an admin gave earlier: the member's own on one, another on the other.
	await call("/silent-role", { mac: "aa:00:00:00:30:05", role: "storage" });
	await call("/silent-role", { mac: "aa:00:00:00:30:06", role: "media" });
	await suggestMerge(
		"aa:00:00:00:30:06",
		"aa:00:00:00:30:05",
		"announces the same hostname, kindle",
	);
	await london.reload();
	await expect(london.getByTestId("device-role")).toHaveText("storage");
	const suggestion = london.getByTestId("suggestion");
	await expect(suggestion.getByTestId("merge-role")).toHaveText(
		"Role after the merge: guest",
	);
	await expect(suggestion.getByLabel("Role to keep")).toHaveCount(0);
	await suggestion.getByRole("button", { name: "Merge" }).click();
	await expect(london.getByTestId("suggestion")).toHaveCount(0);
	await expect(london.getByTestId("device-role")).toHaveText("guest");
	await london.goto("/devices");
	await expect(london.getByTestId("my-device")).toHaveCount(1);
	await expect(london.getByTestId("my-device-role")).toHaveText("guest");
});

test("merge.choose-survivor: an admin confirms a suggestion with its evidence and picks the role", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:07", "192.168.8.137", "macbook");
	await addDevice("aa:00:00:00:30:08", "192.168.1.138", "macbook");
	await call("/silent-role", { mac: "aa:00:00:00:30:07", role: "admin" });
	await suggestMerge(
		"aa:00:00:00:30:08",
		"aa:00:00:00:30:07",
		"announces the same hostname, macbook",
	);
	await addUser("merger@example.com", [app.adminsGroup]);
	const page = await signedInPage(
		browser,
		"merger@example.com",
		"/admin/merges",
	);
	const errors = collectErrors(page);
	const suggestion = page
		.getByTestId("suggestion")
		.filter({ hasText: "aa:00:00:00:30:08" });
	await expect(suggestion.getByTestId("evidence")).toHaveText(
		"announces the same hostname, macbook",
	);
	await expect(suggestion.getByLabel("Role to keep")).toHaveValue("admin");
	await suggestion.getByLabel("Role to keep").selectOption("media");
	await suggestion.getByRole("button", { name: "Merge" }).click();
	await expect(
		page.getByTestId("suggestion").filter({ hasText: "aa:00:00:00:30:08" }),
	).toHaveCount(0);

	await page.goto("/admin");
	const detail = await openDevice(page, "aa:00:00:00:30:07");
	await expect(detail).toContainText("aa:00:00:00:30:08");
	await expect(page.getByLabel("Role of aa:00:00:00:30:07")).toHaveValue(
		"media",
	);
	await expect(page.locator('[data-mac="aa:00:00:00:30:08"]')).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("edit.admin-all: an admin changes a device's name, role, owner and tailnet node, and adds a person", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:09", "192.168.1.139", "rpi");
	await addUser("editor@example.com", [app.adminsGroup]);
	const page = await signedInPage(
		browser,
		"editor@example.com",
		"/admin/people",
	);
	const errors = collectErrors(page);
	await page.getByLabel("Name of new person").fill("Anca");
	await page
		.getByLabel("HA person in London of new person")
		.fill("person.anca");
	await page.getByRole("button", { name: "Add person" }).click();
	const anca = page.locator('[data-testid="person"][data-name="Anca"]');
	await expect(anca).toContainText("owns 0 devices");
	await expect(page.getByLabel("HA person in London of Anca")).toHaveValue(
		"person.anca",
	);

	await page.goto("/admin");
	const row = await openDevice(page, "aa:00:00:00:30:09");
	await page.getByLabel("Name of aa:00:00:00:30:09").fill("rpi-garage");
	await row.getByRole("button", { name: "Rename" }).click();
	await expect(row.getByTestId("device-title")).toHaveText("rpi-garage");
	await page.getByLabel("Role of aa:00:00:00:30:09").selectOption("infra-ha");
	await expect(page.getByLabel("Role of aa:00:00:00:30:09")).toHaveValue(
		"infra-ha",
	);
	await page.getByLabel("Owner of aa:00:00:00:30:09").selectOption({
		label: "Anca",
	});
	await expect(row.getByTestId("owner-line")).toHaveText("Anca's device");
	await page.getByLabel("Tailnet node of aa:00:00:00:30:09").fill("42");
	await row.getByRole("button", { name: "Link" }).click();
	await expect(row.getByTestId("tailnet-line")).toContainText(
		"tailnet node 42",
	);

	await page.reload();
	await openDevice(page, "aa:00:00:00:30:09");
	await expect(page.getByLabel("Name of aa:00:00:00:30:09")).toHaveValue(
		"rpi-garage",
	);
	await expect(page.getByLabel("Role of aa:00:00:00:30:09")).toHaveValue(
		"infra-ha",
	);
	await expect(
		page.getByLabel("Owner of aa:00:00:00:30:09").locator("option:checked"),
	).toHaveText("Anca");
	await expect(
		page.getByLabel("Tailnet node of aa:00:00:00:30:09"),
	).toHaveValue("42");
	await page.goto("/admin/people");
	await expect(anca).toContainText("owns 1 device");
	expect(errors).toEqual([]);
});

test("role.log-would-block: the devices page shows a device's would-block counts and its pending reservation", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:0a", "192.168.8.140", "tv");
	await call("/would-block", {
		site: "london",
		mac: "aa:00:00:00:30:0a",
		dst: "10.0.20.200",
		port: "tcp/445",
		count: 7,
	});
	await call("/reservation", {
		mac: "aa:00:00:00:30:0a",
		site: "london",
		ip: null,
	});
	await addUser("counter@example.com", [app.adminsGroup]);
	const page = await signedInPage(browser, "counter@example.com", "/admin");
	await expect(
		page
			.locator('[data-mac="aa:00:00:00:30:0a"]')
			.getByTestId("flag-would-block"),
	).toHaveText("would block 7");
	const row = await openDevice(page, "aa:00:00:00:30:0a");
	await expect(row.getByTestId("would-block")).toContainText(
		/7\s*connections in all/,
	);
	await expect(row.getByTestId("would-block")).toContainText(
		"7 to 10.0.20.200 tcp/445 in London",
	);
	await expect(row.getByTestId("reservations")).toContainText("London pending");
	await expect(row.getByTestId("last-seen")).toContainText("London");
});

test("ports.show-admin: the devices page shows open ports with their last check, web ports as links to the page", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:20", "192.168.8.150", "printer");
	await addDevice("aa:00:00:00:30:21", "192.168.1.151", "plug");
	await portCheck("aa:00:00:00:30:20", "192.168.8.150", [
		{ port: 22, scheme: null, title: null },
		{ port: 80, scheme: "http", title: "Printer Setup" },
		{ port: 443, scheme: "https", title: null },
	]);
	await portCheck("aa:00:00:00:30:21", "192.168.1.151", []);
	await addUser("ports@example.com", [app.adminsGroup]);
	const page = await signedInPage(browser, "ports@example.com", "/admin");
	const errors = collectErrors(page);

	const ports = (await openDevice(page, "aa:00:00:00:30:20")).getByTestId(
		"ports",
	);
	const web = ports.getByRole("link", { name: "80 Printer Setup" });
	await expect(web).toHaveAttribute("href", "http://192.168.8.150/");
	await expect(web).toHaveAttribute("target", "_blank");
	await expect(ports.getByRole("link", { name: "443" })).toHaveAttribute(
		"href",
		"https://192.168.8.150/",
	);
	await expect(ports.getByText("22", { exact: true })).toBeVisible();
	await expect(ports.getByRole("link")).toHaveCount(2);
	await expect(ports).toContainText("checked");

	const none = (await openDevice(page, "aa:00:00:00:30:21")).getByTestId(
		"ports",
	);
	await expect(none).toContainText("none open");
	await expect(none).toContainText("checked");
	expect(errors).toEqual([]);
});

test("sync.site-status: the sites page shows each router's last sync and flags one silent for over 10 minutes", async ({
	browser,
}) => {
	await call("/site-sync", { site: "london", minutesAgo: 1 });
	await call("/site-sync", { site: "sofia", minutesAgo: 30 });
	await addUser("watcher@example.com", [app.adminsGroup]);
	const page = await signedInPage(
		browser,
		"watcher@example.com",
		"/admin/sites",
	);
	const london = page.locator('[data-site="london"]');
	const sofia = page.locator('[data-site="sofia"]');
	await expect(london.getByTestId("site-status")).toHaveText("syncing");
	await expect(sofia.getByTestId("site-status")).toHaveText("not syncing");
	await call("/site-sync", { site: "sofia", minutesAgo: null });
	await page.reload();
	await expect(sofia.getByTestId("site-status")).toHaveText("not syncing");
	await expect(sofia.getByTestId("site-last-sync")).toContainText(
		"last sync never",
	);
});

test("role.site-mode: an admin switches Sofia to enforce, London keeps its own settings, and Sofia can be managed now its agent applies a managed body", async ({
	browser,
}) => {
	await addUser("moder@example.com", [app.adminsGroup]);
	const page = await signedInPage(browser, "moder@example.com", "/admin/sites");
	const errors = collectErrors(page);
	await expect(page.getByLabel("Mode of sofia")).toHaveValue("log");
	await expect(page.getByLabel("Mode of london")).toHaveValue("enforce");
	await expect(page.getByLabel("Management of sofia")).toHaveValue("observe");
	// site.observe-only, phase 2 step 2: Sofia's agent applies reservations
	// and log-mode rules, so the switch offers manage for both sites.
	await expect(
		page.getByLabel("Management of sofia").locator('option[value="manage"]'),
	).toBeEnabled();
	await expect(page.locator('[data-site="sofia"]')).not.toContainText(
		"its router only observes",
	);
	await expect(
		page.getByLabel("Management of london").locator('option[value="manage"]'),
	).toBeEnabled();
	await page.getByLabel("Management of sofia").selectOption("manage");
	await expect(page.getByLabel("Management of sofia")).toHaveValue("manage");
	await page.reload();
	await expect(page.getByLabel("Management of sofia")).toHaveValue("manage");
	await page.getByLabel("Management of sofia").selectOption("observe");
	await expect(page.getByLabel("Management of sofia")).toHaveValue("observe");
	await page.getByLabel("Mode of london").selectOption("log");
	await expect(page.getByLabel("Mode of london")).toHaveValue("log");
	await page.getByLabel("Mode of sofia").selectOption("enforce");
	await expect(page.getByLabel("Mode of sofia")).toHaveValue("enforce");
	await page.reload();
	await expect(page.getByLabel("Mode of sofia")).toHaveValue("enforce");
	await expect(page.getByLabel("Management of sofia")).toHaveValue("observe");
	await expect(page.getByLabel("Mode of london")).toHaveValue("log");
	// Put the seeds back for the other tests.
	await page.getByLabel("Mode of london").selectOption("enforce");
	await expect(page.getByLabel("Mode of london")).toHaveValue("enforce");
	await page.getByLabel("Mode of sofia").selectOption("log");
	await expect(page.getByLabel("Mode of sofia")).toHaveValue("log");
	await page.reload();
	await expect(page.getByLabel("Mode of london")).toHaveValue("enforce");
	await expect(page.getByLabel("Mode of sofia")).toHaveValue("log");
	expect(errors).toEqual([]);
});

test("owner.people-list: an admin links a person to an account seen at sign-in, and that person's self-service claim lands on the same person", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:0c", "192.168.8.142", "ines-phone");
	await addUser("ines@example.com", [app.usersGroup]);
	// Ines signs in once, so the app has seen her account.
	const seen = await signedInPage(browser, "ines@example.com", "/");
	await expect(seen.getByTestId("username")).toHaveText("ines@example.com");
	await seen.context().close();

	await addUser("linker@example.com", [app.adminsGroup]);
	const admin = await signedInPage(
		browser,
		"linker@example.com",
		"/admin/people",
	);
	const errors = collectErrors(admin);
	await admin.getByLabel("Name of new person").fill("Ines");
	await admin.getByRole("button", { name: "Add person" }).click();
	const ines = admin.locator('[data-testid="person"][data-name="Ines"]');
	await expect(ines).toContainText("no account linked");
	await admin
		.getByLabel("Account of Ines")
		.selectOption({ label: "ines@example.com" });
	await ines.getByRole("button", { name: "Save" }).click();
	await expect(ines).toContainText("signs in as ines@example.com");

	const phone = await signedInPage(
		browser,
		"ines@example.com",
		"/",
		"192.168.8.142",
	);
	await claimFrom(phone);
	await expect(phone.getByTestId("device-owner")).toHaveText("Ines");

	await admin.reload();
	await expect(ines).toContainText("owns 1 device");
	await expect(
		admin.locator('[data-testid="person"][data-name="ines@example.com"]'),
	).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("sync.registry-wins-ties: the conflicts page shows an overwritten router edit with both versions, and dismisses it", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:30:0b", "192.168.8.141", "printer");
	await call("/conflict", {
		site: "london",
		mac: "aa:00:00:00:30:0b",
		kind: "overwritten",
		router: { ip: "192.168.8.30" },
		registry: { ip: "192.168.8.31" },
	});
	await addUser("arbiter@example.com", [app.adminsGroup]);
	const page = await signedInPage(
		browser,
		"arbiter@example.com",
		"/admin/conflicts",
	);
	const conflict = page.locator('[data-testid="conflict"]', {
		hasText: "192.168.8.30",
	});
	await expect(conflict).toContainText("The registry overwrote a router edit");
	await expect(conflict).toContainText('{"ip":"192.168.8.31"}');
	await conflict.getByRole("button", { name: "Dismiss" }).click();
	await expect(conflict).toHaveCount(0);
	await page.getByLabel("Show dismissed").check();
	await expect(conflict).toContainText("dismissed");
});
