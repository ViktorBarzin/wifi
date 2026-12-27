/**
 * The tailnet policy the registry pushes to Headscale (role.tailnet,
 * role.same-everywhere; contracts/consumers.md "Headscale policy push").
 * Pure and client-safe: no server imports.
 *
 * The base policy (infra stacks/headscale/acl.hujson, via Vault) keeps every
 * user's grants, the floor. On top of it each linked Known device that has a
 * role gets a host alias `kd-<name>` for its node's tailnet IPv4, and each
 * role with such a device gets one grant per ROLE_GRANTS row, from the
 * role's aliases to that row's destination. Tailnet rules are a union of
 * allows, so a role only adds. EVERYONE_GRANTS stay site-only: on the
 * tailnet the base policy is what everyone reaches.
 *
 * Hosts, not tags: in Headscale 0.29 a tagged node stops being user-owned
 * and loses its user's grants (research R5).
 */
import { type Grant, ROLE_GRANTS, ROLES, type Role } from "./roles";

/** The prefix of every host alias the registry writes; the base must not use it. */
export const HOST_PREFIX = "kd-";

/**
 * Admin's 0.0.0.0/0 as two halves: Headscale refuses 0.0.0.0/0 as a grant
 * destination ("use * or autogroup:internet"), and `*` means only the
 * tailnet ranges in 0.29.
 */
export const ALL_IPV4 = ["0.0.0.0/1", "128.0.0.0/1"] as const;

/** One Known device linked to a Headscale node. */
export interface TailnetLink {
	deviceId: string;
	name: string | null;
	role: Role | null;
	nodeId: number;
}

/** A Headscale grant: who, to where, on which protocols and ports. */
export interface TailnetGrant {
	src: string[];
	dst: string[];
	ip: string[];
}

export interface TailnetPolicy {
	/** The policy text, JSON with two-space indent: the same links give the same bytes. */
	policy: string;
	/** Linked node ids that Headscale does not list, or that have no IPv4, ascending. */
	missing: number[];
}

/** A grant's destination in Headscale terms. */
export function grantDst(grant: Grant): string[] {
	return grant.dst === "0.0.0.0/0" ? [...ALL_IPV4] : [grant.dst];
}

/** A grant's protocols and ports in Headscale terms: `*`, or `<proto>:<port>` with ranges as `a-b`. */
export function grantIp(grant: Grant): string[] {
	if (grant.proto === "any") return ["*"];
	return grant.ports
		.split(",")
		.map((port) => `${grant.proto}:${port.trim().replace(":", "-")}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The base policy plus each linked device's host and its role's grants. Throws on a base it cannot extend. */
export function buildTailnetPolicy(
	baseJson: string,
	links: readonly TailnetLink[],
	nodeIps: ReadonlyMap<number, string>,
): TailnetPolicy {
	const doc: unknown = JSON.parse(baseJson);
	if (!isObject(doc)) throw new Error("the base policy is not a JSON object");
	const baseHosts = doc.hosts;
	if (baseHosts !== undefined && !isObject(baseHosts))
		throw new Error("the base policy's hosts is not an object");
	const taken = Object.keys(baseHosts ?? {}).find((k) =>
		k.startsWith(HOST_PREFIX),
	);
	if (taken !== undefined)
		throw new Error(
			`the base policy already has the host ${taken}; ${HOST_PREFIX} hosts are the registry's`,
		);
	const baseGrants = doc.grants;
	if (baseGrants !== undefined && !Array.isArray(baseGrants))
		throw new Error("the base policy's grants is not a list");

	const missing: number[] = [];
	const hosts = new Map<string, string>();
	const aliasesByRole = new Map<Role, string[]>();
	for (const link of links) {
		const ip = nodeIps.get(link.nodeId);
		if (ip === undefined) {
			missing.push(link.nodeId);
			continue;
		}
		if (link.role === null) continue;
		const alias = `${HOST_PREFIX}${link.name ?? link.deviceId}`;
		if (hosts.has(alias))
			throw new Error(`two linked devices share the host alias ${alias}`);
		hosts.set(alias, `${ip}/32`);
		const aliases = aliasesByRole.get(link.role) ?? [];
		aliases.push(alias);
		aliasesByRole.set(link.role, aliases);
	}

	const grants: TailnetGrant[] = [];
	for (const role of ROLES) {
		const aliases = aliasesByRole.get(role);
		if (aliases === undefined) continue;
		const src = [...aliases].sort();
		for (const grant of ROLE_GRANTS[role])
			grants.push({ src, dst: grantDst(grant), ip: grantIp(grant) });
	}

	if (hosts.size > 0) {
		const added = [...hosts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		doc.hosts = { ...baseHosts, ...Object.fromEntries(added) };
	}
	if (grants.length > 0) doc.grants = [...(baseGrants ?? []), ...grants];
	return {
		policy: JSON.stringify(doc, null, 2),
		missing: missing.sort((a, b) => a - b),
	};
}
