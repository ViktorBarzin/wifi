import { describe, expect, test } from "bun:test";
import { render, screen, within } from "@testing-library/react";

import type { SiteNetworkView, SiteSummary } from "#/lib/access";
import { HouseMap } from "./house-map";
import { RoleNetworkGrid } from "./role-network-grid";

const READ = "2026-12-28T10:00:00.000Z";
const SITES: SiteSummary[] = [
	{ id: "sofia", label: "Sofia", manage: "observe", mode: "log" },
	{ id: "london", label: "London", manage: "manage", mode: "enforce" },
];
let nextId = 1;
const net = (
	siteId: string | null,
	cidr: string,
	kind: SiteNetworkView["kind"],
	vlan: number | null = null,
): SiteNetworkView => ({
	id: nextId++,
	siteId,
	siteName: siteId === null ? null : siteId === "sofia" ? "Sofia" : "London",
	cidr,
	kind,
	vlan,
	description: "",
	readAt: READ,
});
const HOME = net("sofia", "192.168.1.0/24", "home");
const GUEST = net("sofia", "192.168.11.0/24", "guest");
const SERVERS = net("sofia", "10.0.20.0/24", "servers", 20);
const CAMERAS = net("sofia", "10.0.30.0/24", "cameras", 30);
const LONDON_HOME = net("london", "192.168.8.0/24", "home");
const TAILNET = net(null, "100.64.0.0/10", "tailnet");
const VALCHEDRYM = net("valchedrym", "192.168.0.0/24", "home");
const NETWORKS = [
	SERVERS,
	GUEST,
	HOME,
	CAMERAS,
	LONDON_HOME,
	TAILNET,
	VALCHEDRYM,
];
const NAMES = { "192.168.1.13": "file-server" };

function roomState(n: SiteNetworkView): string | undefined {
	const room = screen
		.getAllByTestId("room")
		.find((el) => el.dataset.networkId === String(n.id));
	return room?.dataset.state;
}

function renderMap(role: Parameters<typeof HouseMap>[0]["role"]) {
	return render(
		<HouseMap
			sites={SITES}
			networks={NETWORKS}
			role={role}
			hostNames={NAMES}
			hereNetworkId={HOME.id}
			hereLabel="nina-ipad"
		/>,
	);
}

describe("HouseMap", () => {
	test("US10.2 access.site-networks: admin lights every network but the guest one", () => {
		const { unmount } = renderMap("admin");
		expect(roomState(SERVERS)).toBe("full");
		expect(roomState(HOME)).toBe("full");
		expect(roomState(CAMERAS)).toBe("full");
		expect(roomState(GUEST)).toBe("isolated");
		expect(screen.getByTestId("road").dataset.state).toBe("full");
		unmount();
	});

	test("US10.2 access.site-networks: infra-k8s reaches all of the server network, infra-ha its named hosts", () => {
		const k8s = renderMap("infra-k8s");
		expect(roomState(SERVERS)).toBe("full");
		expect(roomState(CAMERAS)).toBe("none");
		k8s.unmount();
		const ha = renderMap("infra-ha");
		expect(roomState(SERVERS)).toBe("part");
		const room = screen
			.getAllByTestId("room")
			.find((el) => el.dataset.networkId === String(SERVERS.id)) as HTMLElement;
		expect(room).toHaveTextContent("Named hosts only:");
		expect(room).toHaveTextContent("cluster API");
		ha.unmount();
	});

	test("US10.2 access.site-networks: a guest reaches the basics' hosts; home networks say devices reach each other", () => {
		const { unmount } = renderMap("guest");
		expect(roomState(SERVERS)).toBe("part");
		expect(roomState(HOME)).toBe("local");
		expect(roomState(CAMERAS)).toBe("none");
		expect(roomState(GUEST)).toBe("isolated");
		expect(screen.getByTestId("road").dataset.state).toBe("none");
		unmount();
	});

	test("US10.2 access.site-networks: a role with a named host on a home network keeps devices reaching each other", () => {
		const { unmount } = renderMap("storage");
		expect(roomState(HOME)).toBe("part");
		const room = screen
			.getAllByTestId("room")
			.find((el) => el.dataset.networkId === String(HOME.id)) as HTMLElement;
		expect(room).toHaveTextContent(
			"Devices on it reach each other, plus file-server",
		);
		unmount();
	});

	test("US10.2 access.site-networks: marks the network this device is on", () => {
		const { unmount } = renderMap("storage");
		const marker = screen.getByTestId("here-marker");
		expect(marker).toHaveTextContent("nina-ipad is here");
		expect(
			marker.closest("[data-testid=room]")?.getAttribute("data-network-id"),
		).toBe(String(HOME.id));
		unmount();
	});

	test("groups networks by house in the given order, with an unknown section last", () => {
		const { unmount } = renderMap("storage");
		const houses = screen.getAllByTestId("house");
		expect(houses.map((h) => h.dataset.site)).toEqual([
			"sofia",
			"london",
			"valchedrym",
		]);
		const sofia = houses[0] as HTMLElement;
		expect(within(sofia).getByText("Observed only")).toBeInTheDocument();
		expect(
			within(houses[1] as HTMLElement).getByText("Roles enforced"),
		).toBeInTheDocument();
		// By kind: home, guest, servers, cameras.
		expect(
			within(sofia)
				.getAllByTestId("room")
				.map((r) => r.dataset.networkId),
		).toEqual([HOME, GUEST, SERVERS, CAMERAS].map((n) => String(n.id)));
		expect(within(sofia).getByText("Servers, VLAN 20")).toBeInTheDocument();
		unmount();
	});
});

describe("RoleNetworkGrid", () => {
	function cell(n: SiteNetworkView, role: string): HTMLElement {
		const row = screen
			.getAllByTestId("grid-row")
			.find((el) => el.dataset.networkId === String(n.id)) as HTMLElement;
		return row.querySelector(`td[data-role="${role}"]`) as HTMLElement;
	}

	test("US10.2 access.site-networks: one cell per role says all, named hosts, devices on it or no", () => {
		const { unmount } = render(
			<RoleNetworkGrid
				sites={SITES}
				networks={NETWORKS}
				hostNames={NAMES}
				hereNetworkId={SERVERS.id}
			/>,
		);
		expect(cell(SERVERS, "admin").dataset.state).toBe("full");
		expect(cell(SERVERS, "infra-k8s").dataset.state).toBe("full");
		expect(cell(SERVERS, "infra-ha").dataset.state).toBe("part");
		expect(cell(SERVERS, "infra-ha")).toHaveTextContent("Named hosts only");
		expect(cell(CAMERAS, "storage").dataset.state).toBe("none");
		expect(cell(HOME, "admin").dataset.state).toBe("full");
		expect(cell(HOME, "guest").dataset.state).toBe("local");
		expect(cell(HOME, "guest")).toHaveTextContent("guest: Devices on it");
		// A bigger role never reads as reaching less on a home network.
		expect(cell(HOME, "storage").dataset.state).toBe("part");
		expect(cell(HOME, "storage")).toHaveTextContent(
			"storage: Devices on it, plus file-server",
		);
		expect(cell(TAILNET, "admin").dataset.state).toBe("full");
		unmount();
	});

	test("US10.2 role.guest-network-closed: a guest network is one isolated cell", () => {
		const { unmount } = render(
			<RoleNetworkGrid sites={SITES} networks={NETWORKS} hostNames={NAMES} />,
		);
		const row = screen
			.getAllByTestId("grid-row")
			.find((el) => el.dataset.networkId === String(GUEST.id)) as HTMLElement;
		const cells = row.querySelectorAll("td");
		expect(cells.length).toBe(1);
		expect(cells[0]?.dataset.state).toBe("isolated");
		expect(row).toHaveTextContent("Isolated: no role reaches it");
		unmount();
	});

	test("marks the row of the network this device is on, and lists the tailnet under every house", () => {
		const { unmount } = render(
			<RoleNetworkGrid
				sites={SITES}
				networks={NETWORKS}
				hostNames={NAMES}
				hereNetworkId={SERVERS.id}
			/>,
		);
		const marked = screen
			.getAllByTestId("grid-row")
			.filter((r) => r.getAttribute("aria-current") === "location");
		expect(marked.map((r) => r.dataset.networkId)).toEqual([
			String(SERVERS.id),
		]);
		const groups = screen
			.getAllByTestId("grid-house")
			.map((g) => g.dataset.site);
		expect(groups).toEqual(["sofia", "london", "valchedrym", "everywhere"]);
		unmount();
	});
});
