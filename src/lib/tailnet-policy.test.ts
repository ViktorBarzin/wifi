/**
 * The tailnet policy the registry pushes to Headscale (role.tailnet,
 * role.same-everywhere): the base policy plus a host per linked device and a
 * grant per role destination, from the same ROLE_GRANTS the routers get.
 */
import { describe, expect, test } from "bun:test";

import { ROLE_GRANTS } from "./roles";
import {
	buildTailnetPolicy,
	grantIp,
	type TailnetLink,
} from "./tailnet-policy";

/** A base shaped like infra stacks/headscale/acl.hujson, as canonical JSON. */
const BASE = {
	groups: { "group:admin": ["vbarzin@gmail.com"] },
	acls: [{ action: "accept", src: ["group:admin"], dst: ["0.0.0.0/0:*"] }],
	hosts: { "k8s-master": "10.0.20.100/32", "traefik-lb": "10.0.20.203/32" },
	tagOwners: { "tag:probe": ["vbarzin@gmail.com"] },
	tests: [{ src: "vbarzin@gmail.com", accept: ["10.0.20.203:443"] }],
};
const BASE_JSON = JSON.stringify(BASE);

const IPS = new Map<number, string>([
	[9, "100.64.0.6"],
	[12, "100.64.0.12"],
	[599, "100.64.0.20"],
	[700, "100.64.0.30"],
]);

const link = (
	nodeId: number,
	name: string | null,
	role: TailnetLink["role"],
	deviceId = `00000000-0000-4000-8000-${String(nodeId).padStart(12, "0")}`,
): TailnetLink => ({ deviceId, name, role, nodeId });

interface PolicyGrant {
	src: string[];
	dst: string[];
	ip: string[];
}
interface PolicyDoc {
	hosts?: Record<string, string>;
	grants?: PolicyGrant[];
	[key: string]: unknown;
}

function parse(policy: string): PolicyDoc {
	return JSON.parse(policy) as PolicyDoc;
}

function kdHosts(doc: PolicyDoc): Record<string, string> {
	return Object.fromEntries(
		Object.entries(doc.hosts ?? {}).filter(([k]) => k.startsWith("kd-")),
	);
}

describe("buildTailnetPolicy", () => {
	test("role.tailnet: an admin device gets a host and a grant to both half ranges, every protocol", () => {
		const { policy, missing } = buildTailnetPolicy(
			BASE_JSON,
			[link(9, "iphone-london", "admin")],
			IPS,
		);
		const doc = parse(policy);
		expect(missing).toEqual([]);
		expect(kdHosts(doc)).toEqual({ "kd-iphone-london": "100.64.0.6/32" });
		expect(doc.grants).toEqual([
			{
				src: ["kd-iphone-london"],
				dst: ["0.0.0.0/1", "128.0.0.0/1"],
				ip: ["*"],
			},
		]);
	});

	test("role.tailnet: no grant ever names 0.0.0.0/0, which Headscale refuses in grants", () => {
		const links = [
			link(9, "iphone-london", "admin"),
			link(12, "k8s-laptop", "infra-k8s"),
			link(599, "anca-mba", "storage"),
		];
		const { policy } = buildTailnetPolicy(BASE_JSON, links, IPS);
		for (const grant of parse(policy).grants ?? [])
			expect(grant.dst).not.toContain("0.0.0.0/0");
	});

	test("role.same-everywhere: infra-ha gets one grant per ROLE_GRANTS row, each port its own entry", () => {
		const { policy } = buildTailnetPolicy(
			BASE_JSON,
			[link(700, "ha-sofia", "infra-ha")],
			IPS,
		);
		const grants = parse(policy).grants ?? [];
		expect(grants).toHaveLength(ROLE_GRANTS["infra-ha"].length);
		expect(grants).toHaveLength(4);
		expect(grants[1]).toEqual({
			src: ["kd-ha-sofia"],
			dst: ["10.0.20.200/32"],
			ip: ["tcp:19532", "tcp:8554", "tcp:8080", "tcp:5432"],
		});
		expect(grants.map((g) => g.dst[0])).toEqual(
			ROLE_GRANTS["infra-ha"].map((g) => g.dst),
		);
	});

	test("role.same-everywhere: an iptables port range a:b becomes Headscale's a-b", () => {
		expect(
			grantIp({ dst: "10.0.20.0/24", proto: "tcp", ports: "8000:8100" }),
		).toEqual(["tcp:8000-8100"]);
		expect(
			grantIp({ dst: "10.0.20.1/32", proto: "udp", ports: "53,5353" }),
		).toEqual(["udp:53", "udp:5353"]);
		expect(grantIp({ dst: "0.0.0.0/0", proto: "any", ports: "any" })).toEqual([
			"*",
		]);
	});

	test("role.tailnet: a guest device adds nothing, and an unnamed device's alias is its id", () => {
		const unnamed = "11111111-2222-4333-8444-555555555555";
		const { policy, missing } = buildTailnetPolicy(
			BASE_JSON,
			[link(9, "guest-phone", null), link(12, null, "storage", unnamed)],
			IPS,
		);
		const doc = parse(policy);
		expect(missing).toEqual([]);
		expect(kdHosts(doc)).toEqual({ [`kd-${unnamed}`]: "100.64.0.12/32" });
		expect(doc.grants).toEqual([
			{ src: [`kd-${unnamed}`], dst: ["192.168.1.13/32"], ip: ["tcp:445"] },
		]);
	});

	test("device.tailnet-link: a linked node missing from Headscale is reported and adds no host", () => {
		const { policy, missing } = buildTailnetPolicy(
			BASE_JSON,
			[
				link(9, "iphone-london", "admin"),
				link(4242, "old-phone", "storage"),
				link(4100, "old-guest", null),
			],
			IPS,
		);
		const doc = parse(policy);
		expect(missing).toEqual([4100, 4242]);
		expect(Object.keys(kdHosts(doc))).toEqual(["kd-iphone-london"]);
		expect(doc.grants?.map((g) => g.dst)).toEqual([
			["0.0.0.0/1", "128.0.0.0/1"],
		]);
	});

	test("role.tailnet: the user's access stays the floor, every base key unchanged", () => {
		const { policy } = buildTailnetPolicy(
			BASE_JSON,
			[link(9, "iphone-london", "admin"), link(599, "anca-mba", "storage")],
			IPS,
		);
		const doc = parse(policy);
		const { hosts, grants: _grants, ...rest } = doc;
		const { hosts: baseHosts, ...baseRest } = BASE;
		expect(rest).toEqual(baseRest);
		expect(
			Object.fromEntries(
				Object.entries(hosts ?? {}).filter(([k]) => !k.startsWith("kd-")),
			),
		).toEqual(baseHosts);
		expect(Object.keys(doc)).toEqual([...Object.keys(BASE), "grants"]);
	});

	test("role.tailnet: with no linked device that has a role, the policy is the base, canonical", () => {
		const canonical = JSON.stringify(BASE, null, 2);
		expect(buildTailnetPolicy(BASE_JSON, [], IPS).policy).toBe(canonical);
		expect(
			buildTailnetPolicy(BASE_JSON, [link(9, "guest-phone", null)], IPS).policy,
		).toBe(canonical);
		expect(parse(canonical).grants).toBeUndefined();
	});

	test("role.tailnet: the same links in any order give the same bytes", () => {
		const links = [
			link(9, "iphone-london", "admin"),
			link(12, "zz-laptop", "admin"),
			link(599, "anca-mba", "storage"),
			link(700, "ha-sofia", "infra-ha"),
		];
		const a = buildTailnetPolicy(BASE_JSON, links, IPS).policy;
		const b = buildTailnetPolicy(BASE_JSON, [...links].reverse(), IPS).policy;
		const c = buildTailnetPolicy(
			BASE_JSON,
			[links[2], links[0], links[3], links[1]].filter(
				(l): l is TailnetLink => l !== undefined,
			),
			new Map([...IPS].reverse()),
		).policy;
		expect(b).toBe(a);
		expect(c).toBe(a);
		expect(parse(a).grants?.[0]?.src).toEqual([
			"kd-iphone-london",
			"kd-zz-laptop",
		]);
	});

	test("role.tailnet: a base that already names a kd- host, or is not a JSON object, is refused", () => {
		const taken = JSON.stringify({
			...BASE,
			hosts: { "kd-x": "100.64.0.1/32" },
		});
		expect(() => buildTailnetPolicy(taken, [], IPS)).toThrow("kd-");
		expect(() => buildTailnetPolicy("{ not json", [], IPS)).toThrow();
		expect(() => buildTailnetPolicy("[]", [], IPS)).toThrow("JSON object");
		expect(() => buildTailnetPolicy("null", [], IPS)).toThrow("JSON object");
	});

	test("role.tailnet: base grants are kept and the role grants follow them", () => {
		const own = { src: ["group:admin"], dst: ["tag:probe"], ip: ["tcp:22"] };
		const base = JSON.stringify({ ...BASE, grants: [own] });
		const { policy } = buildTailnetPolicy(
			base,
			[link(599, "anca-mba", "storage")],
			IPS,
		);
		expect(parse(policy).grants).toEqual([
			own,
			{ src: ["kd-anca-mba"], dst: ["192.168.1.13/32"], ip: ["tcp:445"] },
		]);
	});

	test("role.tailnet: two devices with the same alias are refused", () => {
		expect(() =>
			buildTailnetPolicy(
				BASE_JSON,
				[link(9, "dup", "admin"), link(12, "dup", "storage")],
				IPS,
			),
		).toThrow("kd-dup");
	});
});
