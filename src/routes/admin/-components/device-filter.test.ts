import { describe, expect, test } from "bun:test";

import {
	groupByHouse,
	matchesDevice,
	NO_FILTERS,
	roleNote,
	wouldBlockTotal,
} from "./device-filter";
import { device, THIS_YEAR } from "./fixtures.test-util";

const ANCA = { id: "00000000-0000-4000-8000-0000000000a2", name: "Anca" };

describe("the admin device list", () => {
	test("search finds a device by name, owner, MAC, hostname or address", () => {
		const d = device({
			reservations: [
				{
					mac: "aa:00:00:00:00:01",
					site: "london",
					ip: "192.168.8.99",
					source: "registry",
				},
			],
		});
		for (const q of [
			"IPAD",
			"nina",
			"aa:00:00:00:00:01",
			"ninas-ipad",
			"192.168.8.21",
			"192.168.8.99",
		])
			expect(matchesDevice(d, { ...NO_FILTERS, q })).toBe(true);
		expect(matchesDevice(d, { ...NO_FILTERS, q: "printer" })).toBe(false);
	});

	test("filters by house, role, owner and unnamed, where none and guest are values too", () => {
		const unseen = device({
			name: null,
			lastSite: null,
			lastSeenAt: null,
			owner: null,
			role: "iot",
		});
		const nina = device();
		const f = NO_FILTERS;
		expect(matchesDevice(nina, { ...f, house: "london" })).toBe(true);
		expect(matchesDevice(nina, { ...f, house: "sofia" })).toBe(false);
		expect(matchesDevice(unseen, { ...f, house: "none" })).toBe(true);
		expect(matchesDevice(nina, { ...f, role: "guest" })).toBe(true);
		expect(matchesDevice(unseen, { ...f, role: "guest" })).toBe(false);
		expect(matchesDevice(unseen, { ...f, role: "iot" })).toBe(true);
		expect(matchesDevice(unseen, { ...f, owner: "none" })).toBe(true);
		expect(matchesDevice(nina, { ...f, owner: ANCA.id })).toBe(false);
		expect(matchesDevice(nina, { ...f, unnamedOnly: true })).toBe(false);
		expect(matchesDevice(unseen, { ...f, unnamedOnly: true })).toBe(true);
	});

	test("groups by the house seen last, in the sites' order, with not seen yet last and named devices first", () => {
		const groups = groupByHouse(
			[
				device({ id: "1", name: "tv", lastSite: "london" }),
				device({ id: "2", name: null, lastSite: null }),
				device({ id: "3", name: "file-server", lastSite: "sofia" }),
				device({
					id: "4",
					name: null,
					lastSite: "sofia",
					lastSeenAt: "2026-12-28T11:00:00.000Z",
				}),
				device({ id: "5", name: "alpha", lastSite: "sofia" }),
			],
			["sofia", "london"],
		);
		expect(groups.map((g) => g.label)).toEqual([
			"Sofia",
			"London",
			"Not seen yet",
		]);
		expect(groups[0]?.devices.map((d) => d.id)).toEqual(["5", "3", "4"]);
	});

	test("would-block counts add up over sites and destinations", () => {
		const d = device({
			wouldBlock: [
				{
					site: "london",
					mac: "aa:00:00:00:00:01",
					dst: "192.168.1.13",
					port: "tcp/445",
					count: 14,
					lastAt: "2026-12-28T10:00:00.000Z",
				},
				{
					site: "sofia",
					mac: "aa:00:00:00:00:01",
					dst: "10.0.20.200",
					port: "tcp/443",
					count: 3,
					lastAt: "2026-12-28T10:00:00.000Z",
				},
			],
		});
		expect(wouldBlockTotal(d)).toBe(17);
	});

	test("US9.6 role.hand-change-cancels-end: a temporary role tells the admin that changing it here cancels the end date", () => {
		expect(
			roleNote(
				{
					role: "storage",
					roleEndsAt: `${THIS_YEAR}-01-03T21:59:59.000Z`,
					roleFallback: null,
				},
				"UTC",
			),
		).toBe(
			"Temporary: storage until 3 Jan, then back to guest. Changing the role here cancels the end date.",
		);
		expect(
			roleNote(
				{ role: "storage", roleEndsAt: null, roleFallback: null },
				"UTC",
			),
		).toBe("Family files.");
	});

	test("role.end-date: the end date is the admin's own calendar day, so 22:30Z on 3 Jan is 4 Jan in Sofia", () => {
		const d = {
			role: "storage",
			roleEndsAt: `${THIS_YEAR}-01-03T22:30:00.000Z`,
			roleFallback: null,
		} as const;
		expect(roleNote(d, "Europe/Sofia")).toContain("storage until 4 Jan,");
		expect(roleNote(d, "Europe/London")).toContain("storage until 3 Jan,");
	});
});
