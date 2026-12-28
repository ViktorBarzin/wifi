import { describe, expect, test } from "bun:test";

import {
	addsNothing,
	compareRoles,
	covers,
	describeRole,
	grantsOf,
	type HostNames,
	neighboursReachEachOther,
	networkOf,
	networkReach,
	type SiteNetworkView,
	siteIdOfSection,
	siteLabel,
} from "./access";
import { EVERYONE_GRANTS, type Grant, ROLE_GRANTS, ROLES } from "./roles";

const names: HostNames = {
	"192.168.1.13": "file-server",
	"192.168.1.127": "nas",
};

const net = (
	cidr: string,
	kind: SiteNetworkView["kind"],
	id = 1,
	siteId: string | null = "sofia",
): SiteNetworkView => ({
	id,
	siteId,
	siteName: siteId === null ? null : "Sofia",
	cidr,
	kind,
	vlan: null,
	description: "",
	readAt: "2026-12-28T10:00:00.000Z",
});

const SERVERS = net("10.0.20.0/24", "servers");
const SOFIA_HOME = net("192.168.1.0/24", "home", 2);

const g = (dst: string, proto: Grant["proto"], ports: string): Grant => ({
	dst,
	proto,
	ports,
});

describe("covers", () => {
	test("a wider destination with every port covers anything inside it", () => {
		expect(
			covers(g("0.0.0.0/0", "any", "any"), g("10.0.20.1/32", "tcp", "443")),
		).toBe(true);
		expect(
			covers(g("10.0.20.0/24", "any", "any"), g("10.0.21.1/32", "tcp", "1")),
		).toBe(false);
	});

	test("ports: same protocol and a superset of ports, lists and ranges", () => {
		const host = "10.0.20.200/32";
		expect(covers(g(host, "tcp", "80,443"), g(host, "tcp", "443"))).toBe(true);
		expect(covers(g(host, "tcp", "8000:8100"), g(host, "tcp", "8080"))).toBe(
			true,
		);
		expect(
			covers(g(host, "tcp", "8000:8100"), g(host, "tcp", "8050:8200")),
		).toBe(false);
		expect(covers(g(host, "udp", "443"), g(host, "tcp", "443"))).toBe(false);
		expect(covers(g(host, "tcp", "443"), g(host, "any", "any"))).toBe(false);
	});
});

describe("describing roles (access.role-reaches-by-name)", () => {
	test("US10.1 access.role-reaches-by-name: each role lists what it reaches by name, with address and port as detail", () => {
		const storage = describeRole("storage", names);
		expect(storage.basics.map((d) => d.name)).toEqual([
			"sign-in page",
			"log collector",
			"web gateway",
		]);
		expect(storage.adds).toEqual([
			{
				dst: "192.168.1.13/32",
				proto: "tcp",
				ports: "445",
				name: "file-server",
				what: "file shares",
				detail: "192.168.1.13 tcp/445",
			},
		]);
		const k8s = describeRole("infra-k8s", names);
		expect(k8s.adds.map((d) => [d.name, d.detail])).toEqual([
			["the Server network", "10.0.20.0/24 any port"],
		]);
	});

	test("US10.1 access.role-reaches-by-name: an address no device holds shows as the address", () => {
		const ha = describeRole("infra-ha", {});
		expect(ha.adds.map((d) => d.name)).toEqual([
			"192.168.1.127",
			"server host",
			"cluster API",
		]);
	});

	test("US10.1 access.role-reaches-by-name: roles that add nothing beyond the basics say so", () => {
		expect(ROLES.filter((r) => addsNothing(r))).toEqual(["iot", "media"]);
		expect(addsNothing("guest")).toBe(true);
		expect(describeRole("guest", names).adds).toEqual([]);
		expect(grantsOf("guest")).toEqual(EVERYONE_GRANTS);
		expect(grantsOf("admin")).toEqual([
			...EVERYONE_GRANTS,
			...ROLE_GRANTS.admin,
		]);
	});
});

describe("comparing roles (access.role-compare)", () => {
	test("US10.3 access.role-compare: guest to storage adds only the file share", () => {
		const { adds, removes } = compareRoles("guest", "storage", names);
		expect(adds.map((d) => d.detail)).toEqual(["192.168.1.13 tcp/445"]);
		expect(removes).toEqual([]);
	});

	test("US10.3 access.role-compare: storage to guest removes the file share", () => {
		const { adds, removes } = compareRoles("storage", "guest", names);
		expect(adds).toEqual([]);
		expect(removes.map((d) => d.name)).toEqual(["file-server"]);
	});

	test("US10.3 access.role-compare: admin adds every network, and nothing it covers is listed as lost", () => {
		expect(
			compareRoles("storage", "admin", names).adds.map((d) => d.name),
		).toEqual(["every network"]);
		expect(compareRoles("storage", "admin", names).removes).toEqual([]);
		expect(
			compareRoles("admin", "storage", names).removes.map((d) => d.name),
		).toEqual(["every network"]);
		expect(compareRoles("storage", "storage", names)).toEqual({
			adds: [],
			removes: [],
		});
	});
});

describe("network reach (access.site-networks)", () => {
	test("US10.2 access.site-networks: a guest network is isolated for every role (role.guest-network-closed)", () => {
		const guestNet = net("192.168.3.0/24", "guest");
		for (const role of [...ROLES, "guest" as const])
			expect(networkReach(role, guestNet, names).reach).toBe("isolated");
	});

	test("US10.2 access.site-networks: a grant containing the network reaches all of it", () => {
		expect(networkReach("admin", SERVERS, names).reach).toBe("all");
		expect(networkReach("infra-k8s", SERVERS, names).reach).toBe("all");
		expect(
			networkReach("admin", net("100.64.0.0/10", "tailnet", 9, null), names)
				.reach,
		).toBe("all");
	});

	test("US10.2 access.site-networks: grants inside the network reach named hosts only", () => {
		const ha = networkReach("infra-ha", SERVERS, names);
		expect(ha.reach).toBe("hosts");
		expect(ha.hosts.map((d) => d.name)).toEqual([
			"sign-in page",
			"log collector",
			"web gateway",
			"server host",
			"cluster API",
		]);
		const guest = networkReach("guest", SERVERS, names);
		expect(guest.reach).toBe("hosts");
		expect(guest.hosts.map((d) => d.dst)).toEqual(
			EVERYONE_GRANTS.map((x) => x.dst),
		);
		// Storage reaches the basics there like every role.
		expect(networkReach("storage", SERVERS, names).hosts).toEqual(guest.hosts);
		const home = networkReach("storage", SOFIA_HOME, names);
		expect(home.reach).toBe("hosts");
		expect(home.hosts.map((d) => d.name)).toEqual(["file-server"]);
	});

	test("US10.2 access.site-networks: no grant in or around it reaches nothing", () => {
		const cameras = net("10.0.40.0/24", "cameras");
		expect(networkReach("storage", cameras, names)).toEqual({
			reach: "none",
			hosts: [],
		});
		expect(
			networkReach("infra-k8s", net("100.64.0.0/10", "tailnet", 9, null), names)
				.reach,
		).toBe("none");
	});

	test("devices on a home network reach each other; on the others they do not", () => {
		expect(neighboursReachEachOther({ kind: "home" })).toBe(true);
		for (const kind of ["guest", "iot", "servers", "tailnet"] as const)
			expect(neighboursReachEachOther({ kind })).toBe(false);
	});

	test("access.site-networks: the current device's network is the smallest one holding its address", () => {
		const wide = net("10.0.0.0/16", "management", 3);
		const nets = [wide, SERVERS, SOFIA_HOME];
		expect(networkOf("10.0.20.5", nets)?.id).toBe(SERVERS.id);
		expect(networkOf("10.0.30.5", nets)?.id).toBe(3);
		expect(networkOf("172.16.0.1", nets)).toBeNull();
		expect(networkOf("fe80::1", nets)).toBeNull();
	});
});

describe("sites", () => {
	test("labels and section ids", () => {
		expect(siteLabel("mladost3")).toBe("Mladost 3");
		expect(siteLabel(null)).toBe("Everywhere");
		expect(siteLabel("elsewhere")).toBe("elsewhere");
		expect(siteIdOfSection("Mladost 3")).toBe("mladost3");
		expect(siteIdOfSection("Sofia")).toBe("sofia");
	});
});
