import { describe, expect, test } from "bun:test";

import type { DeviceSummary } from "#/lib/registry";
import type { Role } from "#/lib/roles";
import { card, THIS_YEAR } from "./fixtures.test-util";
import { fallbackSentence, gainText, wouldBlockLines } from "./request-text";

const NAMES = { "192.168.1.13": "file-server" };

/** The card fixture's device, typed as present. */
function cardDevice(): DeviceSummary {
	const d = card().device;
	if (!d) throw new Error("the card fixture has no device");
	return d;
}

describe("an admin's request card", () => {
	test("US10.3 access.role-compare: the card says what the asked role adds to the device's role, by name", () => {
		expect(gainText(null, "storage", NAMES)).toBe(
			"Adds file-server: file shares.",
		);
		expect(gainText("storage", "media", NAMES)).toBe(
			"Loses file-server: file shares.",
		);
		expect(gainText("media", "iot", NAMES)).toBe(
			"Reaches nothing more than it does now.",
		);
	});

	test("access.role-compare: several destinations read as a list, and what is lost is its own sentence", () => {
		const names = { ...NAMES, "192.168.1.127": "proxmox" };
		expect(gainText("storage", "infra-ha", names)).toBe(
			"Adds proxmox: NFS backups; server host: journal upload, vacuum camera, history database; and cluster API: starting and stopping the vacuum camera. Loses file-server: file shares.",
		);
	});

	test("US9.5 role.end-date: the fallback is the device's role at approval, not the role it had when asked", () => {
		const c = card({
			fromRole: null,
			device: { ...cardDevice(), role: "media" },
		});
		expect(
			fallbackSentence(c, "storage", `${THIS_YEAR}-01-04T21:59:59.000Z`, "UTC"),
		).toBe("nina-ipad goes back to media on 4 Jan.");
	});

	test("US9.2 request.admin-decides: approving with no end date keeps the role until an admin changes it", () => {
		expect(fallbackSentence(card(), "storage", null, "UTC")).toBe(
			"No end date: nina-ipad keeps storage until an admin changes it.",
		);
	});

	test("US9.6 role.hand-change-cancels-end, role.end-date: approving over a temporary role says its current end date no longer applies and keeps that role's own fallback", () => {
		const temporary = (roleFallback: Role | null) =>
			card({
				device: {
					...cardDevice(),
					role: "storage",
					roleEndsAt: `${THIS_YEAR}-01-03T21:59:59.000Z`,
					roleFallback,
				},
				role: "admin",
			});
		expect(
			fallbackSentence(
				temporary(null),
				"admin",
				`${THIS_YEAR}-12-29T18:00:00.000Z`,
				"UTC",
			),
		).toBe(
			"nina-ipad goes back to guest on 29 Dec. Its current end date, 3 Jan, no longer applies.",
		);
		expect(
			fallbackSentence(
				temporary("iot"),
				"admin",
				`${THIS_YEAR}-12-29T18:00:00.000Z`,
				"UTC",
			),
		).toBe(
			"nina-ipad goes back to iot on 29 Dec. Its current end date, 3 Jan, no longer applies.",
		);
	});

	test("the would-block counts the asked role allows read as one line each, named when the registry knows the address", () => {
		const c = card({
			wouldBlockAllowed: [
				{ site: "london", dst: "192.168.1.13", port: "tcp/445", count: 14 },
			],
		});
		expect(wouldBlockLines(c, NAMES)).toEqual([
			"Its guest role would block 14 connections to 192.168.1.13 tcp/445 (file-server) in London; storage allows them.",
		]);
	});
});
