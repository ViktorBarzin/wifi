/**
 * Device names and site addresses. Client-safe: no server imports, no
 * database. A name becomes `<name>.viktorbarzin.lan` (the DNS import reads it
 * from the registry), so it is one lowercase DNS label.
 */
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const OCTET = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)$/;

/**
 * A device name: one lowercase DNS label. The registry never adds a site
 * suffix, and a name a person chose may name a site, such as projector-london
 * (name.no-site-suffix).
 */
export function isValidName(value: string): boolean {
	return NAME.test(value);
}

/** A dotted-quad IPv4 address as an unsigned 32-bit number; null for anything else, leading zeros included. */
export function parseIpv4(value: string): number | null {
	const parts = value.split(".");
	if (parts.length !== 4) return null;
	let n = 0;
	for (const part of parts) {
		if (!OCTET.test(part)) return null;
		n = n * 256 + Number(part);
	}
	return n;
}

export function formatIpv4(n: number): string {
	return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** An IPv4 network in `a.b.c.d/len` form, with no host bits set; null otherwise. */
export function parseCidr(
	value: string,
): { network: number; broadcast: number } | null {
	const [address = "", len = "", ...rest] = value.split("/");
	if (rest.length > 0 || !/^(3[0-2]|[12]?\d)$/.test(len)) return null;
	const base = parseIpv4(address);
	if (base === null) return null;
	const size = 2 ** (32 - Number(len));
	if (base % size !== 0) return null;
	return { network: base, broadcast: base + size - 1 };
}

/** What a site's address checks need: its `sites` row's lan_cidr and the pool its router reported. */
export interface SiteRange {
	lanCidr: string;
	poolStart: string | null;
	poolEnd: string | null;
}

/**
 * An address a Site reservation may hold at this site: a host on the main LAN
 * other than the router (the first host, .1 at every site), and outside the
 * DHCP pool when the router has reported one (reservation.outside-pool).
 */
export function isReservableAddress(value: string, site: SiteRange): boolean {
	const ip = parseIpv4(value);
	const lan = parseCidr(site.lanCidr);
	if (ip === null || lan === null) return false;
	if (ip <= lan.network + 1 || ip >= lan.broadcast) return false;
	if (site.poolStart === null || site.poolEnd === null) return true;
	// An unreadable pool refuses every address rather than risk one inside it.
	const start = parseIpv4(site.poolStart);
	const end = parseIpv4(site.poolEnd);
	return start !== null && end !== null && (ip < start || ip > end);
}

const LONDON: SiteRange = {
	lanCidr: "192.168.8.0/24",
	poolStart: null,
	poolEnd: null,
};

/** A host address on 192.168.8.0/24 other than the router's: the format-2 London check. */
export function isFixedAddress(value: string): boolean {
	return isReservableAddress(value, LONDON);
}
