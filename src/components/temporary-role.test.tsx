import { describe, expect, test } from "bun:test";
import { render, screen } from "@testing-library/react";

import type { Role } from "#/lib/roles";
import { formatEndDate, formatWhen } from "./registry";
import { RoleBadge } from "./role-badge";
import { TemporaryRole, temporaryRoleText } from "./temporary-role";

const STORAGE: Role = "storage";
const NO_ROLE: Role | null = null;

describe("TemporaryRole", () => {
	test("US9.2 role.end-date: a temporary role reads 'until <day>, then <fallback>'", () => {
		const end = `${new Date().getUTCFullYear()}-12-31T21:59:59.000Z`;
		expect(temporaryRoleText("storage", end, null)).toBe(
			"storage until 31 Dec, then guest",
		);
		expect(temporaryRoleText("admin", end, "storage")).toBe(
			"admin until 31 Dec, then storage",
		);
		const { unmount } = render(
			<TemporaryRole role={STORAGE} endsAt={end} fallback={null} />,
		);
		expect(screen.getByTestId("temporary-role")).toHaveTextContent(
			"storage until 31 Dec, then guest",
		);
		unmount();
	});

	test("a permanent role is the role alone; no role is guest", () => {
		expect(temporaryRoleText("media", null, null)).toBe("media");
		expect(temporaryRoleText(null, null, null)).toBe("guest");
	});
});

describe("dates", () => {
	test("an end date shows its UTC day, with the year when it is not this year", () => {
		const now = new Date("2026-12-28T12:00:00Z");
		expect(formatEndDate("2026-12-31T21:59:59.000Z", now)).toBe("31 Dec");
		expect(formatEndDate("2027-01-04T21:59:59.000Z", now)).toBe("4 Jan 2027");
	});

	test("a time shows in UTC, the same on the server and in the browser", () => {
		expect(formatWhen("2026-12-28T09:05:00.000Z")).toBe("28 Dec, 09:05 UTC");
	});
});

describe("RoleBadge", () => {
	test("no role is a guest badge", () => {
		const { unmount } = render(<RoleBadge role={NO_ROLE} />);
		const badge = screen.getByTestId("role-badge");
		expect(badge).toHaveTextContent("guest");
		expect(badge.dataset.role).toBe("guest");
		unmount();
	});
});
