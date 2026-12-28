/**
 * The admin device list's search, filters and house groups (mock D "All
 * devices"). Pure and client-safe, so it is tested without a browser.
 */
import { siteLabel } from "#/lib/access";
import type { KnownDeviceView } from "#/lib/registry";
import { ROLE_SUMMARY, type Role } from "#/lib/roles";
import { formatEndDate } from "#/lib/time-zone";

/** "" means any. `house` is a site id or "none" (never seen); `owner` a person id or "none". */
export interface DeviceFilters {
	q: string;
	house: string;
	role: Role | "guest" | "";
	owner: string;
	unnamedOnly: boolean;
}

export const NO_FILTERS: DeviceFilters = {
	q: "",
	house: "",
	role: "",
	owner: "",
	unnamedOnly: false,
};

/** The device's name, else the hostname it announced last, else its first MAC. */
export function deviceLabel(d: KnownDeviceView): string {
	return (
		d.name ??
		d.sightings.find((s) => s.hostname)?.hostname ??
		d.macs[0]?.mac ??
		d.id
	);
}

/** Every text a search looks in: name, hostnames, owner, MACs and addresses. */
function searchText(d: KnownDeviceView): string {
	return [
		d.name,
		d.owner?.name,
		...d.macs.map((m) => m.mac),
		...d.sightings.flatMap((s) => [s.ip, s.hostname]),
		...d.reservations.map((r) => r.ip),
		...d.ports.map((p) => p.ip),
	]
		.filter((v): v is string => typeof v === "string" && v !== "")
		.join("\n")
		.toLowerCase();
}

export function matchesDevice(d: KnownDeviceView, f: DeviceFilters): boolean {
	const q = f.q.trim().toLowerCase();
	if (q !== "" && !searchText(d).includes(q)) return false;
	if (f.house !== "" && (d.lastSite ?? "none") !== f.house) return false;
	if (f.role !== "" && (d.role ?? "guest") !== f.role) return false;
	if (f.owner !== "" && (d.owner?.id ?? "none") !== f.owner) return false;
	if (f.unnamedOnly && d.name !== null) return false;
	return true;
}

export interface HouseGroup {
	/** A site id, or null for devices not seen yet. */
	site: string | null;
	label: string;
	devices: KnownDeviceView[];
}

/**
 * Devices by the house they were seen at last, in `siteOrder` (unknown sites
 * after it), "Not seen yet" last. Inside a group: named first by name, then
 * unnamed by when they were seen last, newest first.
 */
export function groupByHouse(
	devices: readonly KnownDeviceView[],
	siteOrder: readonly string[],
): HouseGroup[] {
	const bySite = new Map<string | null, KnownDeviceView[]>();
	for (const d of devices) {
		const list = bySite.get(d.lastSite) ?? [];
		list.push(d);
		bySite.set(d.lastSite, list);
	}
	const rank = (site: string | null) => {
		if (site === null) return Number.MAX_SAFE_INTEGER;
		const i = siteOrder.indexOf(site);
		return i === -1 ? siteOrder.length : i;
	};
	return [...bySite.entries()]
		.sort(([a], [b]) => rank(a) - rank(b) || (a ?? "").localeCompare(b ?? ""))
		.map(([site, list]) => ({
			site,
			label: site === null ? "Not seen yet" : siteLabel(site),
			devices: list.sort(byNameThenSeen),
		}));
}

function byNameThenSeen(a: KnownDeviceView, b: KnownDeviceView): number {
	if (a.name !== null && b.name !== null) return a.name.localeCompare(b.name);
	if (a.name !== null) return -1;
	if (b.name !== null) return 1;
	return (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "");
}

/** All connections a device's role would refuse, summed over sites and destinations. */
export function wouldBlockTotal(d: KnownDeviceView): number {
	return d.wouldBlock.reduce((n, w) => n + w.count, 0);
}

/**
 * The line under the admin's role picker. A temporary role says a change
 * here cancels its end date, since every role write but an approval clears
 * it (role.hand-change-cancels-end).
 */
export function roleNote(
	d: Pick<KnownDeviceView, "role" | "roleEndsAt" | "roleFallback">,
	timeZone: string,
): string {
	const role = d.role ?? "guest";
	if (d.roleEndsAt === null) return `${ROLE_SUMMARY[role]}.`;
	return `Temporary: ${role} until ${formatEndDate(d.roleEndsAt, timeZone)}, then back to ${d.roleFallback ?? "guest"}. Changing the role here cancels the end date.`;
}
