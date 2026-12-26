import { describe, expect, test } from "bun:test";

import {
	EVERYONE_GRANTS,
	type Grant,
	grantSpec,
	isRole,
	mayAssignOwn,
	ROLE_ACCESS,
	ROLE_GRANTS,
	ROLES,
	type Role,
	roleOf,
} from "./roles";

const admin = { member: true, admin: true };
const storage = { member: true, admin: false };
const stranger = { member: false, admin: false };

describe("roles", () => {
	test("the six roles; guest is no role", () => {
		expect([...ROLES]).toEqual([
			"admin",
			"storage",
			"iot",
			"infra-ha",
			"infra-k8s",
			"media",
		]);
		expect(isRole("iot")).toBe(true);
		expect(isRole("guest")).toBe(false);
	});

	test("an admin's role is admin, a member's is storage, anyone else has none", () => {
		expect(roleOf(admin)).toBe("admin");
		expect(roleOf(storage)).toBe("storage");
		expect(roleOf(stranger)).toBeNull();
	});

	test("on their own device a person may set only their own role or guest", () => {
		expect(mayAssignOwn(storage, "storage")).toBe(true);
		expect(mayAssignOwn(storage, null)).toBe(true);
		expect(mayAssignOwn(storage, "admin")).toBe(false);
		expect(mayAssignOwn(storage, "iot")).toBe(false);
		expect(mayAssignOwn(admin, "admin")).toBe(true);
		expect(mayAssignOwn(admin, null)).toBe(true);
		expect(mayAssignOwn(admin, "storage")).toBe(false);
		expect(mayAssignOwn(stranger, null)).toBe(false);
	});
});

describe("grants", () => {
	const CIDR = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
	const PORTS = /^\d+([:,]\d+)*$/;
	const valid = (g: Grant) =>
		CIDR.test(g.dst) &&
		(g.proto === "any" ? g.ports === "any" : PORTS.test(g.ports));

	test("role.fixed-list: every role has at least one grant, and every grant is router syntax", () => {
		for (const role of ROLES) {
			expect(ROLE_GRANTS[role].length).toBeGreaterThan(0);
			for (const g of ROLE_GRANTS[role]) expect(valid(g)).toBe(true);
		}
		for (const g of EVERYONE_GRANTS) expect(valid(g)).toBe(true);
		expect(Object.keys(ROLE_GRANTS).sort()).toEqual([...ROLES].sort());
	});

	test("role.everyone-reaches: every device reaches the sign-in page, the log collector and Traefik", () => {
		expect(EVERYONE_GRANTS.map(grantSpec)).toEqual([
			"10.0.20.215/32 tcp/443",
			"10.0.20.208/32 tcp/514",
			"10.0.20.203/32 tcp/443",
		]);
	});

	test("role.same-everywhere: the grants are London's role rules, port for port", () => {
		const specs = (role: Role) => ROLE_GRANTS[role].map(grantSpec);
		expect(specs("admin")).toEqual(["0.0.0.0/0 any"]);
		expect(specs("storage")).toEqual(["192.168.1.13/32 tcp/445"]);
		expect(specs("infra-ha")).toEqual([
			"192.168.1.127/32 tcp/2049",
			"10.0.20.200/32 tcp/19532,8554,8080,5432",
			"10.0.20.100/32 tcp/6443",
			"10.0.20.203/32 tcp/443",
		]);
		expect(specs("infra-k8s")).toEqual(["10.0.20.0/24 any"]);
		expect(specs("media")).toEqual(["10.0.20.203/32 tcp/443"]);
	});

	test("role.same-everywhere: a role the role map says reaches nothing extra is granted only what everyone reaches", () => {
		const everyone = new Set(EVERYONE_GRANTS.map(grantSpec));
		for (const role of ROLES)
			if (ROLE_ACCESS[role].length === 0)
				for (const g of ROLE_GRANTS[role])
					expect(everyone.has(grantSpec(g))).toBe(true);
	});
});
