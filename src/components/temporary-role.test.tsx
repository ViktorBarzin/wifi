import { describe, expect, test } from "bun:test";
import { render, screen } from "@testing-library/react";

import type { Role } from "#/lib/roles";
import { RoleBadge } from "./role-badge";
import { TemporaryRole, temporaryRoleText } from "./temporary-role";

const STORAGE: Role = "storage";
const NO_ROLE: Role | null = null;

describe("TemporaryRole", () => {
	test("US9.2 role.end-date: a temporary role reads 'until <day>, then <fallback>'", () => {
		const end = `${new Date().getUTCFullYear()}-12-31T21:59:59.000Z`;
		expect(temporaryRoleText("storage", end, null, "UTC")).toBe(
			"storage until 31 Dec, then guest",
		);
		expect(temporaryRoleText("admin", end, "storage", "UTC")).toBe(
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
		expect(temporaryRoleText("media", null, null, "UTC")).toBe("media");
		expect(temporaryRoleText(null, null, null, "UTC")).toBe("guest");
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
