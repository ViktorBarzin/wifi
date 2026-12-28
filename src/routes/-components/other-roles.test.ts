import { describe, expect, test } from "bun:test";

import { addsText } from "./other-roles";

const NAMES = { "192.168.1.13": "file-server" };

describe("addsText", () => {
	test("US10.3 access.role-compare: each role option says what it adds to the device's role now", () => {
		expect(addsText("guest", "storage", NAMES)).toBe(
			"Adds file-server: file shares",
		);
		expect(addsText("storage", "media", NAMES)).toBe(
			"Adds nothing beyond the basics today",
		);
		// A role inside what the device has already adds nothing new, and says so.
		expect(addsText("admin", "storage", NAMES)).toBe(
			"Adds nothing to what admin reaches",
		);
	});

	test("access.role-compare: several destinations read as a list, since each label holds commas", () => {
		const names = { ...NAMES, "192.168.1.127": "proxmox" };
		expect(addsText("guest", "infra-ha", names)).toBe(
			"Adds proxmox: NFS backups; server host: journal upload, vacuum camera, history database; and cluster API: starting and stopping the vacuum camera",
		);
	});
});
