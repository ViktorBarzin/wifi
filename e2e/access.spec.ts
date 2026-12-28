import { expect, type Page, test } from "@playwright/test";

import { app } from "../src/app.config";
import { formatWhen } from "../src/lib/time-zone";
import {
	addDevice,
	addUser,
	collectErrors,
	deviceIdOf,
	nameDevice,
	type SeedNetwork,
	seedNetworks,
	signedInPage,
} from "./fixtures";
import { E2E_TIME_ZONE } from "./time-zone";

/**
 * Roles and networks (spec US10): what each role reaches by name, each
 * house's networks as the last read of the address inventory left them,
 * and what a role change adds and removes. One test per acceptance
 * scenario, named by its spec ID. The networks are seeded as the read pass
 * writes them; the read itself is off in test and unit-tested against
 * saved phpIPAM answers.
 */

const NETWORKS: SeedNetwork[] = [
	{
		id: 101,
		siteName: "Sofia",
		cidr: "192.168.1.0/24",
		kind: "home",
		vlan: null,
	},
	{
		id: 102,
		siteName: "Sofia",
		cidr: "10.0.20.0/24",
		kind: "servers",
		vlan: 20,
	},
	{ id: 103, siteName: "Sofia", cidr: "192.168.3.0/24", kind: "iot", vlan: 30 },
	{
		id: 104,
		siteName: "Sofia",
		cidr: "192.168.5.0/24",
		kind: "guest",
		vlan: 50,
	},
	{
		id: 105,
		siteName: "London",
		cidr: "192.168.8.0/24",
		kind: "home",
		vlan: null,
	},
	{
		id: 106,
		siteName: null,
		cidr: "100.64.0.0/10",
		kind: "tailnet",
		vlan: null,
	},
];

const row = (page: Page, id: number) =>
	page.locator(`[data-testid="grid-row"][data-network-id="${id}"]`);
const cell = (page: Page, id: number, role: string) =>
	row(page, id).locator(`td[data-role="${role}"]`);

async function memberOn(
	username: string,
	mac: string,
	ip: string,
	browser: Parameters<typeof signedInPage>[0],
	path = "/access",
): Promise<Page> {
	await addDevice(mac, ip, `${username.split("@")[0]}-phone`);
	await addUser(username, [app.usersGroup]);
	return signedInPage(browser, username, path, ip);
}

test("US10.1 access.role-reaches-by-name: each role lists what it reaches by name with address and port as detail, and roles that add nothing say so", async ({
	browser,
}) => {
	await seedNetworks(NETWORKS);
	const page = await memberOn(
		"looker@example.com",
		"aa:00:00:00:50:01",
		"192.168.8.171",
		browser,
	);
	const errors = collectErrors(page);
	const roles = page.getByTestId("every-role");
	const role = (r: string) =>
		roles.locator(`[data-testid="role-row"][data-role="${r}"]`);
	await expect(roles.getByTestId("role-row")).toHaveCount(7);

	// An address no registry device holds shows as the address.
	const share = role("storage").locator(
		'[data-testid="destination"][data-dst="192.168.1.13/32"]',
	);
	await expect(share).toHaveText(
		"192.168.1.13: file shares 192.168.1.13 tcp/445",
	);
	await expect(role("infra-k8s").getByTestId("destination")).toHaveText(
		"the Server network: every port 10.0.20.0/24 any port",
	);
	await expect(role("admin").getByTestId("destination")).toContainText(
		"every network: every port",
	);
	await expect(role("infra-ha")).toContainText(
		"server host: journal upload, vacuum camera, history database",
	);
	for (const r of ["media", "iot"])
		await expect(role(r).getByTestId("adds-nothing")).toHaveText(
			"Nothing beyond the basics today",
		);
	await expect(role("guest").getByTestId("adds-nothing")).toHaveText(
		"The basics only",
	);

	// Once a registry device is named and seen at that address, the name shows.
	await addDevice("aa:00:00:00:50:02", "192.168.1.13", "nas");
	await nameDevice("aa:00:00:00:50:02", "file-server");
	await page.reload();
	await expect(share).toHaveText(
		"file-server: file shares 192.168.1.13 tcp/445",
	);
	expect(errors).toEqual([]);
});

test("US10.2 access.site-networks: each house's networks with their ranges, whether a role reaches all of one, named hosts only or nothing, and the current device's network marked", async ({
	browser,
}) => {
	await seedNetworks(NETWORKS);
	const page = await memberOn(
		"mapper@example.com",
		"aa:00:00:00:50:03",
		"192.168.8.173",
		browser,
	);
	const errors = collectErrors(page);

	// The grid: one row per network, grouped by house, with its range.
	const grid = page.getByTestId("role-network-grid");
	await expect(grid.locator('[data-testid="grid-house"]')).toHaveCount(3);
	await expect(
		grid.locator(
			'[data-testid="grid-house"][data-site="sofia"] [data-testid="grid-row"]',
		),
	).toHaveCount(4);
	await expect(row(page, 102)).toContainText("10.0.20.0/24");
	await expect(row(page, 102)).toContainText("VLAN 20");
	await expect(cell(page, 102, "admin")).toHaveAttribute("data-state", "full");
	await expect(cell(page, 102, "infra-k8s")).toHaveAttribute(
		"data-state",
		"full",
	);
	await expect(cell(page, 102, "infra-ha")).toHaveAttribute(
		"data-state",
		"part",
	);
	await expect(cell(page, 102, "infra-ha")).toContainText(
		"Named hosts only: sign-in page, log collector, web gateway, server host, cluster API",
	);
	// Every role reaches the basics, which live on the Server network.
	await expect(cell(page, 102, "guest")).toContainText(
		"Named hosts only: sign-in page, log collector, web gateway",
	);
	await expect(cell(page, 101, "storage")).toHaveAttribute(
		"data-state",
		"part",
	);
	// The file server's name once a registry device holds its address (US10.1),
	// on top of what every role keeps on a home network.
	await expect(cell(page, 101, "storage")).toContainText(
		/Devices on it, plus (file-server|192\.168\.1\.13)$/,
	);
	await expect(cell(page, 101, "guest")).toHaveAttribute("data-state", "local");
	await expect(cell(page, 103, "storage")).toHaveAttribute(
		"data-state",
		"none",
	);
	await expect(cell(page, 103, "admin")).toHaveAttribute("data-state", "full");
	await expect(cell(page, 106, "admin")).toHaveAttribute("data-state", "full");
	await expect(cell(page, 106, "storage")).toHaveAttribute(
		"data-state",
		"none",
	);
	// A guest network is closed to every role.
	await expect(row(page, 104).locator("td")).toHaveCount(1);
	await expect(row(page, 104).locator("td")).toHaveAttribute(
		"data-state",
		"isolated",
	);

	// The device's own network is marked, in the grid and on the map.
	await expect(row(page, 105)).toHaveAttribute("aria-current", "location");
	await expect(row(page, 105)).toContainText("This device is here");
	await expect(
		page.locator('[data-testid="grid-row"][aria-current="location"]'),
	).toHaveCount(1);
	await expect(page.getByTestId("here-network")).toHaveText(
		"You are on Home Wi-Fi 192.168.8.0/24 at London.",
	);
	const map = page.getByTestId("house-map");
	const room = (id: number) => map.locator(`[data-network-id="${id}"]`).first();
	await expect(
		map
			.locator('[data-testid="room"][data-network-id="105"]')
			.getByTestId("here-marker"),
	).toBeVisible();

	// Picking a role lights what it reaches on the map.
	const chips = page.getByTestId("role-chips");
	const pick = async (r: string) => {
		await chips.locator(`label:has(input[value="${r}"])`).click();
		await expect(map).toHaveAttribute("data-role", r);
	};
	await pick("admin");
	await expect(room(103)).toHaveAttribute("data-state", "full");
	await expect(room(104)).toHaveAttribute("data-state", "isolated");
	await pick("storage");
	await expect(room(103)).toHaveAttribute("data-state", "none");
	await expect(room(101)).toHaveAttribute("data-state", "part");
	await expect(room(102)).toHaveAttribute("data-state", "part");
	expect(errors).toEqual([]);
});

test("US10.3 access.role-compare: picking a role on the request form shows what it adds to and removes from the device's role now", async ({
	browser,
}) => {
	const page = await memberOn(
		"chooser@example.com",
		"aa:00:00:00:50:04",
		"192.168.8.174",
		browser,
		"/",
	);
	const errors = collectErrors(page);
	const deviceId = await deviceIdOf("aa:00:00:00:50:04");
	await page.goto(`/request?device=${deviceId}`);
	const form = page.getByTestId("request-form");
	const choice = (r: string) =>
		form.getByTestId("role-choice").locator(`label[data-role="${r}"]`);
	const panel = page.getByTestId("now-after");
	const share = '[data-testid="destination"][data-dst="192.168.1.13/32"]';

	// A guest device: storage adds the file shares.
	await expect(choice("storage")).toContainText(/Adds \S+: file shares$/);
	await choice("storage").click();
	await expect(panel.getByTestId("now").getByTestId("role-badge")).toHaveText(
		"guest",
	);
	await expect(panel.getByTestId("now").locator(share)).toHaveCount(0);
	await expect(panel.getByTestId("after").locator(share)).toContainText(
		": file shares 192.168.1.13 tcp/445",
	);
	await expect(panel.getByTestId("after-text")).toHaveText(
		"Keeps storage until an admin changes it.",
	);

	// The same device with storage: media removes the shares and adds nothing.
	await page.goto("/");
	await page
		.getByRole("button", { name: "Give this device my role (storage)" })
		.click();
	await expect(page.getByTestId("device-role")).toHaveText("storage");
	await page.goto(`/request?device=${deviceId}`);
	await expect(choice("storage")).toContainText("Its role now");
	await expect(choice("storage").locator("input")).toBeDisabled();
	await choice("media").click();
	const removed = panel.getByTestId("now").locator(share);
	await expect(removed).toBeVisible();
	await expect(removed).toHaveCSS("text-decoration-line", "line-through");
	await expect(panel.getByTestId("after").locator(share)).toHaveCount(0);
	await expect(panel.getByTestId("after")).toContainText("Nothing more today");
	await choice("infra-ha").click();
	await expect(panel.getByTestId("after")).toContainText(
		"192.168.1.127: NFS backups",
	);
	await expect(removed).toHaveCSS("text-decoration-line", "line-through");
	expect(errors).toEqual([]);
});

test("US10.4 access.networks-from-inventory: when the address inventory cannot be read, the page shows the networks read last, with their time", async ({
	browser,
}) => {
	const readAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
	readAt.setUTCSeconds(0, 0);
	await seedNetworks(NETWORKS, {
		readAt: readAt.toISOString(),
		error: "phpIPAM answered 503",
	});
	const page = await memberOn(
		"stale@example.com",
		"aa:00:00:00:50:05",
		"192.168.8.175",
		browser,
	);
	const errors = collectErrors(page);
	const failed = page.getByTestId("networks-read-failed");
	await expect(failed).toContainText("The last read of the networks failed at");
	await expect(failed).toContainText("phpIPAM answered 503");
	await expect(failed).toContainText(
		"This page shows the networks from the read before.",
	);
	await expect(page.getByTestId("networks-read-at")).toHaveText(
		`Networks read from the address inventory ${formatWhen(readAt.toISOString(), E2E_TIME_ZONE)}.`,
	);
	await expect(page.getByTestId("grid-row")).toHaveCount(NETWORKS.length);
	await expect(row(page, 102)).toContainText("10.0.20.0/24");

	// The next good read clears the warning.
	await seedNetworks(NETWORKS);
	await page.reload();
	await expect(page.getByTestId("networks-read-failed")).toHaveCount(0);
	expect(errors).toEqual([]);
});
