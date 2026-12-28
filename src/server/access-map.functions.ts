/**
 * The roles and networks page (spec US10, access.*): every house and its
 * networks as last read from phpIPAM, the read's outcome, the registry
 * names of the grants' addresses, and the network the person's device is
 * on. Members only.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import {
	type HostNames,
	type NetworkSyncView,
	networkOf,
	type SiteNetworkView,
	type SiteSummary,
	siteLabel,
} from "#/lib/access";
import type { DeviceSummary } from "#/lib/registry";
import { requireMember } from "./auth.server";
import { pool } from "./db.server";
import { grantHostNames, readAccessMap } from "./networks.server";
import * as registry from "./registry.server";
import { clientIp } from "./wifi.server";

export interface AccessMapPage {
	sites: SiteSummary[];
	networks: SiteNetworkView[];
	sync: NetworkSyncView;
	hostNames: HostNames;
	/** Where the person is: their address, its network and the device there. */
	here: {
		ip: string | null;
		networkId: number | null;
		device: DeviceSummary | null;
	};
}

export const getAccessMap = createServerFn({ method: "GET" }).handler(
	async (): Promise<AccessMapPage> => {
		const request = getRequest();
		await requireMember(request);
		const db = pool.getDb();
		const ip = clientIp(request);
		const { networks, sync } = await readAccessMap(db);
		const found = ip === null ? null : await registry.findDeviceByIp(db, ip);
		const summaries = found
			? await registry.deviceSummaries(db, [found.device.id])
			: new Map<string, DeviceSummary>();
		return {
			sites: (await registry.listSites(db)).map((s) => ({
				id: s.id,
				label: siteLabel(s.id),
				manage: s.manage,
				mode: s.mode,
			})),
			networks,
			sync,
			hostNames: await grantHostNames(db),
			here: {
				ip,
				networkId: ip === null ? null : (networkOf(ip, networks)?.id ?? null),
				device: found ? (summaries.get(found.device.id) ?? null) : null,
			},
		};
	},
);
