import { describe, expect, test } from "bun:test";
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";

import { formatEndDate, formatWhen, useTimeZone } from "./time-zone";

function Asked({ at }: { at: string }) {
	return <span>{`Asked ${formatWhen(at, useTimeZone())}`}</span>;
}

describe("useTimeZone", () => {
	test("the server renders in UTC; the browser hydrates that text without a mismatch, then shows its own zone", async () => {
		const at = "2026-12-28T14:05:00.000Z";
		const html = renderToString(<Asked at={at} />);
		expect(html).toContain("Asked 28 Dec, 14:05 UTC");

		const tz = process.env.TZ;
		process.env.TZ = "Europe/Sofia";
		const container = document.createElement("div");
		container.innerHTML = html;
		const errors: unknown[] = [];
		try {
			await act(async () => {
				hydrateRoot(container, <Asked at={at} />, {
					onRecoverableError: (error) => errors.push(error),
				});
			});
			expect(errors).toEqual([]);
			expect(container.textContent).toBe("Asked 28 Dec, 16:05");
		} finally {
			// Assigning undefined stores the string "undefined" and keeps Sofia.
			if (tz === undefined) delete process.env.TZ;
			else process.env.TZ = tz;
		}
	});
});

describe("times in the viewer's zone", () => {
	test("a time shows in the viewer's zone: 14:05Z is 16:05 in Sofia and 14:05 in London in winter", () => {
		expect(formatWhen("2026-12-28T14:05:00.000Z", "Europe/Sofia")).toBe(
			"28 Dec, 16:05",
		);
		expect(formatWhen("2026-12-28T14:05:00.000Z", "Europe/London")).toBe(
			"28 Dec, 14:05",
		);
		expect(formatWhen("2026-07-28T14:05:00.000Z", "Europe/London")).toBe(
			"28 Jul, 15:05",
		);
	});

	test("a time near midnight takes the zone's day", () => {
		expect(formatWhen("2026-12-31T22:30:00.000Z", "Europe/Sofia")).toBe(
			"1 Jan, 00:30",
		);
	});

	test("the server render, in UTC, says so", () => {
		expect(formatWhen("2026-12-28T09:05:00.000Z", "UTC")).toBe(
			"28 Dec, 09:05 UTC",
		);
	});

	test("September is Sep, as every other month is three letters", () => {
		expect(formatWhen("2026-09-02T08:00:00.000Z", "Europe/London")).toBe(
			"2 Sep, 09:00",
		);
	});
});

describe("end dates in the viewer's zone", () => {
	test("an end date takes the zone's calendar day: 22:30Z on 3 Jan is 4 Jan in Sofia", () => {
		const now = new Date("2026-12-28T12:00:00Z");
		expect(formatEndDate("2027-01-03T22:30:00.000Z", "Europe/Sofia", now)).toBe(
			"4 Jan 2027",
		);
		expect(
			formatEndDate("2027-01-03T22:30:00.000Z", "Europe/London", now),
		).toBe("3 Jan 2027");
	});

	test("the year shows when it is not the current year in that zone", () => {
		const now = new Date("2026-12-28T12:00:00Z");
		expect(formatEndDate("2026-12-31T21:59:59.000Z", "UTC", now)).toBe(
			"31 Dec",
		);
		expect(formatEndDate("2027-01-04T21:59:59.000Z", "UTC", now)).toBe(
			"4 Jan 2027",
		);
		// 22:30Z on 31 Dec is already the new year in Sofia, for both dates.
		const newYearInSofia = new Date("2026-12-31T22:30:00Z");
		expect(
			formatEndDate("2027-01-04T21:59:59.000Z", "Europe/Sofia", newYearInSofia),
		).toBe("4 Jan");
		expect(
			formatEndDate("2027-01-04T21:59:59.000Z", "UTC", newYearInSofia),
		).toBe("4 Jan 2027");
	});
});
