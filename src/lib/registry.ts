/**
 * The Device registry's read models as the UI and the router API see them
 * (specs/001-device-registry). Client-safe: no server imports. Dates are ISO
 * strings; JSON values from the database are JSON text.
 */
import type { WebScheme } from "./ports";
import type { Role } from "./roles";

export const SITE_MANAGES = ["observe", "manage"] as const;
/** observe: sightings and presence only; manage: the registry writes reservations and role rules (site.observe-only). */
export type SiteManage = (typeof SITE_MANAGES)[number];

export const SITE_MODES = ["log", "enforce"] as const;
/** log: count would-block connections; enforce: reject them (role.site-mode). */
export type SiteMode = (typeof SITE_MODES)[number];

export type ReservationSource = "registry" | "router";

export const CONFLICT_KINDS = [
	"overwritten",
	"refused",
	"mass_delete",
	"dhcp_test_failed",
] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

/** A site's router counts as not syncing once its last sync is older than this (sync.site-status). */
export const SITE_STALE_MS = 10 * 60 * 1000;

export interface PersonRef {
	id: string;
	name: string;
}

export interface DeviceMacView {
	mac: string;
	/** The MAC-rewriting extender that made it (device.extender-mac). */
	extender: string | null;
}

export interface SightingView {
	mac: string;
	site: string;
	ip: string;
	hostname: string | null;
	lastSeenAt: string;
}

export interface ReservationView {
	mac: string;
	site: string;
	/** null: pending, no free address yet (reservation.pending-when-full). */
	ip: string | null;
	source: ReservationSource;
}

export interface WouldBlockView {
	site: string;
	mac: string;
	dst: string;
	/** `<proto>/<port>`, e.g. `tcp/443`. */
	port: string;
	count: number;
	lastAt: string;
}

/** One port the last check found open (ports.web-title). */
export interface OpenPortView {
	port: number;
	/** The scheme that answered an HTTP request; null: no web page. */
	scheme: WebScheme | null;
	/** The page's title, when the answer had one. */
	title: string | null;
}

/** The last check of one MAC's address (ports.replace-result). */
export interface PortCheckView {
	mac: string;
	site: string;
	ip: string;
	checkedAt: string;
	/** Sorted by port; empty: nothing open. */
	open: OpenPortView[];
}

/**
 * The tailnet push's last outcome (role.tailnet), for the admin page. One
 * refused or failed push stops every role and link change from reaching the
 * tailnet, so admins see it, not only the alert.
 */
export interface TailnetStatusView {
	/** Why the last pass failed (`refused: <Headscale's reason>`, `unauthorized`, ...); null when it succeeded. */
	lastError: string | null;
	lastErrorAt: string | null;
	/** The last pass that left the live policy equal to the one built; null before the first. */
	lastInSyncAt: string | null;
}

/** One Known device with everything the registry holds about it. */
export interface KnownDeviceView {
	id: string;
	name: string | null;
	role: Role | null;
	owner: PersonRef | null;
	tailnetNodeId: number | null;
	/** The linked node is not in Headscale's node list at the tailnet push's last look (device.tailnet-link). */
	tailnetMissing: boolean;
	lastSite: string | null;
	lastSeenAt: string | null;
	createdAt: string;
	updatedAt: string;
	updatedBy: string | null;
	/** Sorted by MAC. */
	macs: DeviceMacView[];
	/** Most recent first. */
	sightings: SightingView[];
	/** Sorted by site, then MAC. */
	reservations: ReservationView[];
	/** Most counted first. */
	wouldBlock: WouldBlockView[];
	/** One per checked MAC, newest check first (ports.show-admin). */
	ports: PortCheckView[];
}

export interface PersonView {
	id: string;
	name: string;
	authSub: string | null;
	haPersonSofia: string | null;
	haPersonLondon: string | null;
	/** How many Known devices the person owns. */
	devices: number;
}

/** The two ends of a merge suggestion, as the merges page shows them. */
export interface SuggestionDevice {
	id: string;
	name: string | null;
	owner: PersonRef | null;
	role: Role | null;
	lastSite: string | null;
	lastSeenAt: string | null;
	macs: string[];
}

export interface MergeSuggestionView {
	/** The unnamed device. */
	device: SuggestionDevice;
	/** The device it probably is. */
	target: SuggestionDevice;
	evidence: string[];
	at: string;
}

export interface ConflictView {
	id: string;
	site: string;
	deviceId: string | null;
	deviceName: string | null;
	kind: ConflictKind;
	/** JSON text, or null. */
	routerValue: string | null;
	/** JSON text, or null. */
	registryValue: string | null;
	at: string;
	dismissedAt: string | null;
}

export interface SiteView {
	id: string;
	lanCidr: string;
	manage: SiteManage;
	mode: SiteMode;
	version: number;
	lastSyncAt: string | null;
	/** No sync yet, or the last one is older than SITE_STALE_MS (sync.site-status). */
	stale: boolean;
	poolStart: string | null;
	poolEnd: string | null;
	haSite: boolean;
}

/** The device a request comes from, found by its address at the site whose main LAN holds it. */
export interface ThisDeviceView {
	device: KnownDeviceView;
	/** The MAC that holds the address. */
	mac: string;
	site: string;
	ip: string;
}
