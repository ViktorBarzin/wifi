/**
 * What a role reaches, in words, and which roles reach each house network
 * (access.role-reaches-by-name, access.role-compare, access.site-networks).
 * Built only from the grants the routers and the tailnet enforce
 * (#/lib/roles), so the words cannot drift from the rules. Client-safe: no
 * server imports. IPv4 only.
 */
import { parseCidr, parseIpv4 } from "./names";
import type { SiteManage, SiteMode } from "./registry";
import { EVERYONE_GRANTS, type Grant, ROLE_GRANTS, type Role } from "./roles";

/** The kinds of network the address inventory marks (`custom_registry_kind`). */
export const NETWORK_KINDS = [
	"home",
	"guest",
	"iot",
	"management",
	"servers",
	"cameras",
	"tailnet",
] as const;
export type NetworkKind = (typeof NETWORK_KINDS)[number];

export function isNetworkKind(value: unknown): value is NetworkKind {
	return (
		typeof value === "string" &&
		(NETWORK_KINDS as readonly string[]).includes(value)
	);
}

export type RoleOrGuest = Role | "guest";

/** Registry device name for a /32 grant address, from the server (no second copy of addresses). */
export type HostNames = Readonly<Record<string, string>>;

/** One thing a role reaches, ready to show. */
export interface Destination {
	dst: string;
	proto: Grant["proto"];
	ports: string;
	/** grant.name, else the registry device at that address, else the address. */
	name: string;
	/** What it is for (grant.what). */
	what: string | null;
	/** Address and port: "192.168.1.13 tcp/445", "10.0.20.0/24 any port". */
	detail: string;
}

/** One network of a house as the address inventory lists it. */
export interface SiteNetworkView {
	/** The phpIPAM subnet id. */
	id: number;
	/** The registry site id; null for the tailnet. */
	siteId: string | null;
	/** The phpIPAM section name; null for the tailnet. */
	siteName: string | null;
	cidr: string;
	kind: NetworkKind;
	vlan: number | null;
	description: string;
	readAt: string;
}

/** The network read's last outcome (access.networks-from-inventory). */
export interface NetworkSyncView {
	lastReadAt: string | null;
	lastError: string | null;
	lastErrorAt: string | null;
}

export interface SiteSummary {
	id: string;
	label: string;
	manage: SiteManage;
	mode: SiteMode;
}

/**
 * How a role reaches a network: all of it, named hosts in it only, nothing,
 * or not at all because it is a guest network closed to the homelab.
 */
export type Reach = "all" | "hosts" | "none" | "isolated";

export interface NetworkReach {
	reach: Reach;
	/** The hosts reached; filled only for "hosts". */
	hosts: Destination[];
}

export const SITE_LABELS: Record<string, string> = {
	sofia: "Sofia",
	london: "London",
	valchedrym: "Valchedrym",
	mladost3: "Mladost 3",
};

/** A site's name for people; null (the tailnet) is "Everywhere". */
export function siteLabel(id: string | null): string {
	if (id === null) return "Everywhere";
	return SITE_LABELS[id] ?? id;
}

/** The site id for a phpIPAM section name: "Mladost 3" is "mladost3". */
export function siteIdOfSection(section: string): string {
	return section.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Everything a role reaches: the basics every device gets plus the role's own grants; a guest gets the basics. */
export function grantsOf(role: RoleOrGuest): readonly Grant[] {
	return role === "guest"
		? EVERYONE_GRANTS
		: [...EVERYONE_GRANTS, ...ROLE_GRANTS[role]];
}

type Range = { network: number; broadcast: number };

function range(cidr: string): Range | null {
	return parseCidr(cidr);
}

function within(inner: Range, outer: Range): boolean {
	return inner.network >= outer.network && inner.broadcast <= outer.broadcast;
}

function overlaps(a: Range, b: Range): boolean {
	return a.network <= b.broadcast && b.network <= a.broadcast;
}

/** Port spans of a multiport list: "80,443" or "8000:8100". */
function portSpans(ports: string): [number, number][] {
	return ports.split(",").map((part) => {
		const [lo = "", hi = lo] = part.trim().split(":");
		return [Number(lo), Number(hi)];
	});
}

function portsCover(outer: string, inner: string): boolean {
	const spans = portSpans(outer);
	return portSpans(inner).every(([lo, hi]) =>
		spans.some(([a, b]) => a <= lo && hi <= b),
	);
}

/** True when `outer` allows everything `inner` allows. */
export function covers(outer: Grant, inner: Grant): boolean {
	const o = range(outer.dst);
	const i = range(inner.dst);
	if (o === null || i === null || !within(i, o)) return false;
	if (outer.proto === "any") return true;
	if (inner.proto === "any" || inner.proto !== outer.proto) return false;
	return portsCover(outer.ports, inner.ports);
}

function hostOf(dst: string): string {
	return dst.endsWith("/32") ? dst.slice(0, -3) : dst;
}

function destination(grant: Grant, names: HostNames): Destination {
	const address = hostOf(grant.dst);
	return {
		dst: grant.dst,
		proto: grant.proto,
		ports: grant.ports,
		name: grant.name ?? names[address] ?? address,
		what: grant.what ?? null,
		detail:
			grant.proto === "any"
				? `${address} any port`
				: `${address} ${grant.proto}/${grant.ports}`,
	};
}

/** A role's own grants that the basics do not already allow. */
function addedGrants(role: RoleOrGuest): Grant[] {
	if (role === "guest") return [];
	return ROLE_GRANTS[role].filter(
		(g) => !EVERYONE_GRANTS.some((e) => covers(e, g)),
	);
}

/** What a role reaches: the basics every device gets, and what the role adds. */
export function describeRole(
	role: RoleOrGuest,
	names: HostNames,
): { basics: Destination[]; adds: Destination[] } {
	return {
		basics: EVERYONE_GRANTS.map((g) => destination(g, names)),
		adds: addedGrants(role).map((g) => destination(g, names)),
	};
}

/** True when a role reaches nothing beyond the basics (media, iot, guest today). */
export function addsNothing(role: RoleOrGuest): boolean {
	return addedGrants(role).length === 0;
}

/** What moving a device from one role to another adds and removes (access.role-compare). */
export function compareRoles(
	from: RoleOrGuest,
	to: RoleOrGuest,
	names: HostNames,
): { adds: Destination[]; removes: Destination[] } {
	const before = grantsOf(from);
	const after = grantsOf(to);
	return {
		adds: addedGrants(to)
			.filter((g) => !before.some((b) => covers(b, g)))
			.map((g) => destination(g, names)),
		removes: addedGrants(from)
			.filter((g) => !after.some((a) => covers(a, g)))
			.map((g) => destination(g, names)),
	};
}

/**
 * Whether a role reaches a network (research R16): a guest network is closed
 * to every role (role.guest-network-closed); a grant whose destination holds
 * the whole network reaches all of it; grants inside it reach those hosts
 * only; otherwise nothing.
 */
export function networkReach(
	role: RoleOrGuest,
	net: Pick<SiteNetworkView, "cidr" | "kind">,
	names: HostNames,
): NetworkReach {
	if (net.kind === "guest") return { reach: "isolated", hosts: [] };
	const n = range(net.cidr);
	if (n === null) return { reach: "none", hosts: [] };
	const grants = [...EVERYONE_GRANTS, ...addedGrants(role)];
	const ranged = grants.flatMap((g) => {
		const r = range(g.dst);
		return r === null ? [] : [{ g, r }];
	});
	if (ranged.some(({ r }) => within(n, r))) return { reach: "all", hosts: [] };
	const inside = ranged.filter(({ r }) => overlaps(r, n));
	if (inside.length === 0) return { reach: "none", hosts: [] };
	return {
		reach: "hosts",
		hosts: inside.map(({ g }) => destination(g, names)),
	};
}

/** Devices on a home network reach each other; the other kinds keep them apart or say nothing about it. */
export function neighboursReachEachOther(
	net: Pick<SiteNetworkView, "kind">,
): boolean {
	return net.kind === "home";
}

/** The smallest listed network holding an IPv4 address; null for none or a non-IPv4 address. */
export function networkOf(
	ip: string,
	nets: readonly SiteNetworkView[],
): SiteNetworkView | null {
	const n = parseIpv4(ip);
	if (n === null) return null;
	let best: SiteNetworkView | null = null;
	let bestSize = Number.POSITIVE_INFINITY;
	for (const net of nets) {
		const r = range(net.cidr);
		if (r === null || n < r.network || n > r.broadcast) continue;
		const size = r.broadcast - r.network;
		if (size < bestSize) {
			best = net;
			bestSize = size;
		}
	}
	return best;
}
