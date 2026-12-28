/** Test data for the admin components: a Known device and a request card. */
import type { AdminRequestCard, KnownDeviceView } from "#/lib/registry";

/** End dates in this year read without a year ("4 Jan"), so the text is the same whenever the tests run. */
export const THIS_YEAR = new Date().getUTCFullYear();

export function device(over: Partial<KnownDeviceView> = {}): KnownDeviceView {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		name: "nina-ipad",
		role: null,
		owner: { id: "00000000-0000-4000-8000-0000000000a1", name: "Nina" },
		tailnetNodeId: null,
		tailnetMissing: false,
		lastSite: "london",
		lastSeenAt: "2026-12-28T10:00:00.000Z",
		createdAt: "2026-12-01T10:00:00.000Z",
		updatedAt: "2026-12-28T10:00:00.000Z",
		updatedBy: null,
		macs: [{ mac: "aa:00:00:00:00:01", extender: null }],
		sightings: [
			{
				mac: "aa:00:00:00:00:01",
				site: "london",
				ip: "192.168.8.21",
				hostname: "Ninas-iPad",
				lastSeenAt: "2026-12-28T10:00:00.000Z",
			},
		],
		reservations: [],
		wouldBlock: [],
		ports: [],
		roleEndsAt: null,
		roleFallback: null,
		openRequest: null,
		...over,
	};
}

export function card(over: Partial<AdminRequestCard> = {}): AdminRequestCard {
	return {
		id: 7,
		status: "open",
		deviceId: "00000000-0000-4000-8000-000000000001",
		deviceName: "nina-ipad",
		device: {
			id: "00000000-0000-4000-8000-000000000001",
			name: "nina-ipad",
			label: "nina-ipad",
			role: null,
			roleEndsAt: null,
			roleFallback: null,
			lastSite: "london",
			lastSeenAt: "2026-12-28T10:00:00.000Z",
			ownerName: "Nina",
		},
		requesterName: "Nina",
		requesterHasEmail: true,
		newcomer: false,
		fromRole: null,
		role: "storage",
		reason: "Need the school scans on the drive",
		endsAt: `${THIS_YEAR}-01-04T21:59:59.000Z`,
		askedAt: "2026-12-27T18:00:00.000Z",
		decidedAt: null,
		decidedBy: null,
		approvedRole: null,
		approvedEndsAt: null,
		note: null,
		wouldBlockAllowed: [],
		...over,
	};
}
