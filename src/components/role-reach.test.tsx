import { describe, expect, test } from "bun:test";
import { render, screen, within } from "@testing-library/react";

import { fallbackAfterApproval } from "#/lib/registry";
import type { Role } from "#/lib/roles";
import { EveryRoleTable } from "./every-role-table";
import { NowAfterPanel } from "./now-after-panel";
import { RoleReachList } from "./role-reach-list";

const STORAGE: Role = "storage";
const NAMES = { "192.168.1.13": "file-server" };

function row(role: string): HTMLElement {
	return screen
		.getAllByTestId("role-row")
		.find((r) => r.dataset.role === role) as HTMLElement;
}

describe("EveryRoleTable", () => {
	test("US10.1 access.role-reaches-by-name: each role names what it reaches, with address and port as detail", () => {
		const { unmount } = render(<EveryRoleTable hostNames={NAMES} />);
		expect(
			screen.getAllByTestId("role-row").map((r) => r.dataset.role),
		).toEqual([
			"admin",
			"infra-k8s",
			"infra-ha",
			"media",
			"storage",
			"iot",
			"guest",
		]);
		const storage = row("storage");
		expect(storage).toHaveTextContent("Family files");
		expect(storage).toHaveTextContent("file-server: file shares");
		expect(storage).toHaveTextContent("192.168.1.13 tcp/445");
		expect(row("admin")).toHaveTextContent("every network: every port");
		unmount();
	});

	test("US10.1 access.role-reaches-by-name: roles that add nothing beyond the basics say so", () => {
		const { unmount } = render(<EveryRoleTable hostNames={NAMES} />);
		for (const role of ["media", "iot"]) {
			expect(within(row(role)).getByTestId("adds-nothing")).toHaveTextContent(
				"Nothing beyond the basics today",
			);
		}
		expect(within(row("guest")).getByTestId("adds-nothing")).toHaveTextContent(
			"The basics only",
		);
		unmount();
	});
});

describe("RoleReachList", () => {
	test("shows the basics when asked: sign-in page, log collector, web gateway", () => {
		const { unmount } = render(
			<RoleReachList role={STORAGE} hostNames={NAMES} showBasics />,
		);
		const names = screen
			.getAllByTestId("destination")
			.map((d) => d.textContent);
		expect(names.some((t) => t?.startsWith("sign-in page"))).toBe(true);
		expect(names.some((t) => t?.startsWith("log collector"))).toBe(true);
		expect(names.some((t) => t?.startsWith("web gateway"))).toBe(true);
		expect(names.some((t) => t?.startsWith("file-server: file shares"))).toBe(
			true,
		);
		unmount();
	});
});

describe("NowAfterPanel", () => {
	test("US10.3 access.role-compare: guest to storage marks the file share as added", () => {
		const { unmount } = render(
			<NowAfterPanel
				deviceLabel="nina-ipad"
				from="guest"
				to="storage"
				backTo="guest"
				endsAt={null}
				hostNames={NAMES}
			/>,
		);
		const after = screen.getByTestId("after");
		const share = within(after).getByTestId("destination");
		expect(share).toHaveTextContent("file-server: file shares");
		expect(share.className).toContain("text-leaf");
		expect(screen.getByTestId("after-text")).toHaveTextContent(
			"Keeps storage until an admin changes it.",
		);
		unmount();
	});

	test("US10.3 access.role-compare: storage to guest strikes the file share out", () => {
		const { unmount } = render(
			<NowAfterPanel
				deviceLabel="nina-ipad"
				from="storage"
				to="guest"
				backTo="storage"
				endsAt="2027-01-04T21:59:59.000Z"
				hostNames={NAMES}
			/>,
		);
		const share = within(screen.getByTestId("now")).getByTestId("destination");
		expect(share.className).toContain("line-through");
		expect(
			within(screen.getByTestId("after")).queryAllByTestId("destination"),
		).toEqual([]);
		expect(screen.getByTestId("after-text")).toHaveTextContent(
			"Goes back to storage on 4 Jan",
		);
		unmount();
	});

	test("role.end-date: a temporary device goes back to its own fallback, not its current role", () => {
		// Nina's iPad is storage until 3 Jan, then guest; she asks for admin for a week.
		const device = {
			role: STORAGE,
			roleEndsAt: "2027-01-03T21:59:59.000Z",
			roleFallback: null,
		};
		const { unmount } = render(
			<NowAfterPanel
				deviceLabel="nina-ipad"
				from={device.role}
				to="admin"
				backTo={fallbackAfterApproval(device) ?? "guest"}
				endsAt="2027-01-04T21:59:59.000Z"
				hostNames={NAMES}
			/>,
		);
		expect(screen.getByTestId("after-text")).toHaveTextContent(
			"Goes back to guest on 4 Jan",
		);
		unmount();
	});

	test("asks for a role before it compares", () => {
		const { unmount } = render(
			<NowAfterPanel
				deviceLabel="nina-ipad"
				from="guest"
				to={null}
				backTo="guest"
				endsAt={null}
				hostNames={NAMES}
			/>,
		);
		expect(screen.getByTestId("after")).toHaveTextContent("Pick a role");
		expect(screen.queryByTestId("after-text")).toBeNull();
		unmount();
	});
});
