import { expect, test } from "@playwright/test";

import { app } from "../src/app.config";
import {
	addDevice,
	addUser,
	call,
	collectErrors,
	openDevice,
	pageFrom,
	signedInPage,
} from "./fixtures";

test("a signed-out visitor sees this device and a sign-in link", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:10:01", "192.168.8.101", "visitor-phone");
	const page = await pageFrom(browser, "192.168.8.101");
	const errors = collectErrors(page);
	await addUser("newcomer@example.com", [app.usersGroup]);
	await call("/login-as", { username: "newcomer@example.com" });
	const home = await page.goto("/");
	expect(home?.status()).toBe(200);
	await expect(
		page.getByRole("link", { name: app.displayName, exact: true }),
	).toBeVisible();
	await expect(page.getByTestId("this-device")).toContainText("visitor-phone");
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	await expect(
		page.getByTestId("device-role").getByTestId("role-badge"),
	).toHaveAttribute("data-role", "guest");
	await expect(
		page.getByText("Sign in to use your role on this device"),
	).toBeVisible();
	const signIn = page.getByRole("main").getByRole("link", { name: "Sign in" });
	await expect(signIn).toHaveAttribute("href", "/api/auth/start?return=%2F");
	await signIn.click();
	await expect(page.getByTestId("username")).toHaveText("newcomer@example.com");
	expect(errors).toEqual([]);
});

test("edit.own-role-self-service: at a London address a member gives the device they are on their role, becomes its owner, then makes it a guest", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:10:02", "192.168.8.102", "anca-macbook");
	await addUser("member@example.com", [app.usersGroup]);
	const page = await signedInPage(
		browser,
		"member@example.com",
		"/",
		"192.168.8.102",
	);
	const errors = collectErrors(page);
	await expect(page.getByTestId("username")).toHaveText("member@example.com");
	await expect(page.getByTestId("device-site")).toHaveText("London");
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	await expect(page.getByTestId("device-owner")).toHaveText("nobody");
	await page
		.getByRole("button", { name: "Give this device my role (storage)" })
		.click();
	await expect(page.getByTestId("device-role")).toHaveText("storage");
	await expect(page.getByTestId("device-owner")).toHaveText(
		"member@example.com",
	);
	await page.getByRole("button", { name: "Make this device a guest" }).click();
	await expect(page.getByTestId("device-role")).toHaveText("guest");
	expect(errors).toEqual([]);
});

test("off every site's home Wi-Fi the page says so and offers no buttons", async ({
	browser,
}) => {
	await addUser("away@example.com", [app.usersGroup]);
	const page = await signedInPage(browser, "away@example.com", "/", "10.9.9.9");
	await expect(page.getByTestId("device-unknown")).toContainText(
		"home Wi-Fi of any house",
	);
	await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);
});

test("on a phone the tab bar's More leads to Account, which shows a long email inside the screen", async ({
	browser,
}) => {
	const email = "a-long-family-member-name@example.com";
	await addUser(email, [app.usersGroup]);
	const page = await signedInPage(browser, email);
	await page.setViewportSize({ width: 390, height: 800 });
	await page.getByRole("button", { name: "More" }).click();
	const account = page
		.getByRole("dialog", { name: "More" })
		.getByRole("link", { name: "Account", exact: true });
	await expect(account).toBeVisible();
	await account.click();
	await page.waitForURL("**/account");
	const user = page.getByRole("main").getByText(email);
	await expect(user).toBeVisible();
	const name = await user.boundingBox();
	if (!name) throw new Error("account page not laid out");
	expect(name.x + name.width).toBeLessThanOrEqual(390);
});

test("on a phone an admin finds the admin pages under More", async ({
	browser,
}) => {
	await addUser("phone-admin@example.com", [app.usersGroup, app.adminsGroup]);
	const page = await signedInPage(browser, "phone-admin@example.com");
	await page.setViewportSize({ width: 390, height: 800 });
	await page.getByRole("button", { name: "More" }).click();
	const more = page.getByRole("dialog", { name: "More" });
	for (const name of [
		"Account",
		"All devices",
		"People",
		"Houses",
		"Merges",
		"Conflicts",
	])
		await expect(more.getByRole("link", { name, exact: true })).toBeVisible();
	await more.getByRole("link", { name: "Houses", exact: true }).click();
	await page.waitForURL("**/admin/sites");
	await expect(more).toBeHidden();
});

test("a non-member is led to the request form, /pending forwards there, and an admin lets them in from Waiting to be let in", async ({
	browser,
}) => {
	await addUser("asker@example.com", []);
	const asker = await signedInPage(browser, "asker@example.com");
	await expect(asker.getByTestId("username")).toHaveText("asker@example.com");
	await expect(
		asker.getByRole("link", { name: "My devices", exact: true }),
	).toHaveCount(0);
	await asker.getByRole("link", { name: "Ask for a role" }).click();
	await expect(asker).toHaveURL(/\/request$/);
	await expect(asker.getByRole("main")).toContainText(
		"You are signed in but not let in yet",
	);
	await asker.goto("/pending");
	await expect(asker).toHaveURL(/\/request$/);
	await expect(asker.getByTestId("no-devices")).toBeVisible();

	await addUser("boss@example.com", [app.adminsGroup]);
	const boss = await signedInPage(
		browser,
		"boss@example.com",
		"/admin/requests",
	);
	const waiting = boss.getByTestId("sign-ins");
	const request = waiting
		.getByTestId("access-request")
		.filter({ hasText: "asker@example.com" });
	await expect(request).toBeVisible();
	await request.getByRole("button", { name: "Approve" }).click();
	await expect(
		waiting
			.getByTestId("access-request")
			.filter({ hasText: "asker@example.com" }),
	).toHaveCount(0);

	await asker.goto("/");
	await expect(asker.getByTestId("username")).toHaveText("asker@example.com");
	await expect(
		asker.getByRole("link", { name: "My devices", exact: true }),
	).toBeVisible();
	await asker.goto("/request");
	await expect(asker.getByRole("main")).not.toContainText("not let in yet");
});

test("the admin pages refuse a member who is not an admin", async ({
	browser,
}) => {
	await addUser("plain@example.com", [app.usersGroup]);
	for (const path of [
		"/admin/requests",
		"/admin",
		"/admin/people",
		"/admin/merges",
		"/admin/conflicts",
		"/admin/sites",
	]) {
		const page = await signedInPage(browser, "plain@example.com", path);
		await expect(page.getByRole("alert")).toContainText("admins only");
		await expect(page.getByTestId("device-row")).toHaveCount(0);
	}
});

test("an admin sets any device's role from the device list", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:10:03", "192.168.8.103", "ha-london");
	await addUser("viktor@example.com", [app.adminsGroup]);
	const page = await signedInPage(browser, "viktor@example.com", "/admin");
	const errors = collectErrors(page);
	await openDevice(page, "aa:00:00:00:10:03");
	const select = page.getByLabel("Role of aa:00:00:00:10:03");
	await expect(select).toHaveValue("guest");
	await select.selectOption("infra-ha");
	await expect(select).toHaveValue("infra-ha");
	await page.reload();
	await openDevice(page, "aa:00:00:00:10:03");
	await expect(page.getByLabel("Role of aa:00:00:00:10:03")).toHaveValue(
		"infra-ha",
	);
	await page.getByLabel("Role of aa:00:00:00:10:03").selectOption("guest");
	await expect(page.getByLabel("Role of aa:00:00:00:10:03")).toHaveValue(
		"guest",
	);
	await page.reload();
	await openDevice(page, "aa:00:00:00:10:03");
	await expect(page.getByLabel("Role of aa:00:00:00:10:03")).toHaveValue(
		"guest",
	);
	expect(errors).toEqual([]);
});

test("an admin names a device, fixes its London address, and sees a clash refused", async ({
	browser,
}) => {
	await addDevice("aa:00:00:00:10:07", "192.168.8.107", "Watch");
	await addDevice("aa:00:00:00:10:08", "192.168.8.108", "*");
	await addUser("namer@example.com", [app.adminsGroup]);
	const page = await signedInPage(browser, "namer@example.com", "/admin");
	const errors = collectErrors(page);
	const detail = await openDevice(page, "aa:00:00:00:10:07");
	await page.getByLabel("Name of aa:00:00:00:10:07").fill("watch-viktor");
	await detail.getByRole("button", { name: "Rename" }).click();
	await expect(detail.getByTestId("device-title")).toHaveText("watch-viktor");
	await expect(detail).toContainText('"Watch"');
	await expect(
		page.locator('[data-mac="aa:00:00:00:10:07"]').getByTestId("row-title"),
	).toHaveText("watch-viktor");
	await page
		.getByLabel("Address of aa:00:00:00:10:07 at london")
		.fill("192.168.8.107");
	await detail.getByRole("button", { name: "Save" }).click();
	await expect(detail.getByTestId("reservations")).toContainText(
		"London 192.168.8.107",
	);
	await page.reload();
	await openDevice(page, "aa:00:00:00:10:07");
	await expect(page.getByLabel("Name of aa:00:00:00:10:07")).toHaveValue(
		"watch-viktor",
	);
	await expect(
		page.getByLabel("Address of aa:00:00:00:10:07 at london"),
	).toHaveValue("192.168.8.107");

	const other = await openDevice(page, "aa:00:00:00:10:08");
	await page.getByLabel("Name of aa:00:00:00:10:08").fill("watch-viktor");
	await other.getByRole("button", { name: "Rename" }).click();
	await expect(other.getByRole("alert")).toContainText("another device's name");
	expect(errors.filter((e) => !e.includes("409"))).toEqual([]);
});
