import {
	type HostNames,
	NETWORK_KINDS,
	type NetworkKind,
	neighboursReachEachOther,
	networkReach,
	type RoleOrGuest,
	type SiteNetworkView,
	type SiteSummary,
	siteLabel,
} from "#/lib/access";
import { cn } from "#/lib/utils";

/**
 * How one network looks for one role, from #/lib/access only:
 * - full: the role reaches all of it;
 * - part: named hosts in it only;
 * - local: the role reaches nothing in it, but devices on it reach each
 *   other (a home network, whatever the role);
 * - none: not reached;
 * - isolated: a guest network, closed to every role.
 * `local` is also its own flag, so "part" on a home network keeps the fact
 * that devices on it reach each other and a bigger role never reads as
 * reaching less.
 */
export type NetworkState = "full" | "part" | "local" | "none" | "isolated";

export function networkState(
	role: RoleOrGuest,
	net: Pick<SiteNetworkView, "cidr" | "kind">,
	names: HostNames,
): { state: NetworkState; hosts: string[]; local: boolean } {
	const { reach, hosts } = networkReach(role, net, names);
	const local = reach !== "isolated" && neighboursReachEachOther(net);
	switch (reach) {
		case "isolated":
			return { state: "isolated", hosts: [], local };
		case "all":
			return { state: "full", hosts: [], local };
		case "hosts":
			return {
				state: "part",
				hosts: [...new Set(hosts.map((h) => h.name))],
				local,
			};
		case "none":
			return { state: local ? "local" : "none", hosts: [], local };
	}
}

export const KIND_LABELS: Record<NetworkKind, string> = {
	home: "Home Wi-Fi",
	guest: "Guest Wi-Fi",
	iot: "IoT",
	management: "Management",
	servers: "Servers",
	cameras: "Cameras",
	tailnet: "Tailnet",
};

/** "Servers, VLAN 20" or "Home Wi-Fi". */
export function networkTitle(net: Pick<SiteNetworkView, "kind" | "vlan">) {
	return net.vlan === null
		? KIND_LABELS[net.kind]
		: `${KIND_LABELS[net.kind]}, VLAN ${net.vlan}`;
}

export interface HouseGroup {
	id: string;
	label: string;
	/** null for a section the registry has no site for. */
	site: SiteSummary | null;
	networks: SiteNetworkView[];
}

function byKind(a: SiteNetworkView, b: SiteNetworkView): number {
	return (
		NETWORK_KINDS.indexOf(a.kind) - NETWORK_KINDS.indexOf(b.kind) ||
		(a.vlan ?? 0) - (b.vlan ?? 0) ||
		a.cidr.localeCompare(b.cidr)
	);
}

/**
 * The houses in the given order, each with its networks by kind, then any
 * section the registry has no site for, and the networks of no house (the
 * tailnet) apart.
 */
export function groupByHouse(
	sites: readonly SiteSummary[],
	networks: readonly SiteNetworkView[],
): { houses: HouseGroup[]; everywhere: SiteNetworkView[] } {
	const houses: HouseGroup[] = sites.map((site) => ({
		id: site.id,
		label: site.label,
		site,
		networks: [],
	}));
	const everywhere: SiteNetworkView[] = [];
	for (const net of networks) {
		if (net.siteId === null) {
			everywhere.push(net);
			continue;
		}
		let house = houses.find((h) => h.id === net.siteId);
		if (!house) {
			house = {
				id: net.siteId,
				label: net.siteName ?? siteLabel(net.siteId),
				site: null,
				networks: [],
			};
			houses.push(house);
		}
		house.networks.push(net);
	}
	for (const house of houses) house.networks.sort(byKind);
	everywhere.sort(byKind);
	return { houses, everywhere };
}

/** How the registry treats a house: enforced, logged, or only watched. */
export function houseMode(site: SiteSummary | null): string {
	if (site === null) return "Not in the registry";
	if (site.manage === "observe") return "Observed only";
	return site.mode === "enforce" ? "Roles enforced" : "Roles logged only";
}

function stateText(
	state: NetworkState,
	role: RoleOrGuest,
	hosts: string[],
	local: boolean,
): string {
	switch (state) {
		case "full":
			return `${role} reaches all of it`;
		case "part":
			return local
				? `Devices on it reach each other, plus ${hosts.join(", ")}`
				: `Named hosts only: ${hosts.join(", ")}`;
		case "local":
			return "Devices on it reach each other";
		case "none":
			return "Not reached";
		case "isolated":
			return "Isolated";
	}
}

const ROOM_STATE: Record<NetworkState, string> = {
	full: "border-role bg-role-soft shadow-[inset_0_0_0_1px_var(--role)]",
	part: "stripes-part border-dashed border-role",
	local: "bg-card",
	none: "bg-card opacity-55",
	isolated: "stripes-closed opacity-80",
};

/**
 * The houses as drawn houses, each network a room lit by how the chosen
 * role reaches it (access.site-networks), the tailnet as the road beneath,
 * and the network this device is on marked.
 */
export function HouseMap({
	sites,
	networks,
	role,
	hostNames,
	hereNetworkId = null,
	hereLabel,
}: {
	sites: SiteSummary[];
	networks: SiteNetworkView[];
	role: RoleOrGuest;
	hostNames: HostNames;
	hereNetworkId?: number | null;
	hereLabel?: string;
}) {
	const { houses, everywhere } = groupByHouse(sites, networks);
	const here = (net: SiteNetworkView) =>
		net.id === hereNetworkId ? (
			<span
				data-testid="here-marker"
				className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-foreground py-0.5 pr-2.5 pl-2 text-xs font-bold whitespace-nowrap text-background"
			>
				<i className="here-dot size-2 rounded-full bg-[#7fe0c9]" />
				{hereLabel ?? "This device"} is here
			</span>
		) : null;
	return (
		<div data-role={role} data-testid="house-map">
			<div className="grid grid-cols-1 items-end gap-4 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fill,minmax(180px,1fr))]">
				{houses.map((house) => {
					const observed = house.site?.manage !== "manage";
					const wide = house.networks.length > 3;
					return (
						<div
							key={house.id}
							data-testid="house"
							data-site={house.id}
							className={cn("flex min-w-0 flex-col", wide && "sm:col-span-2")}
						>
							<div
								aria-hidden="true"
								className={cn(
									"-mx-2 h-10 [clip-path:polygon(50%_0,100%_100%,0_100%)]",
									observed ? "bg-border" : "bg-[#9fb3aa] dark:bg-[#4e625a]",
								)}
							/>
							<div
								className={cn(
									"flex-1 rounded-b-lg border border-t-0 bg-card p-3.5",
									observed && "border-[1.5px] border-dashed bg-card/60",
								)}
							>
								<div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
									<h3 className="text-[17px] font-bold">{house.label}</h3>
									<span className="text-xs text-muted-foreground">
										{houseMode(house.site)}
									</span>
								</div>
								{house.networks.length === 0 ? (
									<p className="text-sm text-muted-foreground">
										No networks read for this house yet.
									</p>
								) : (
									<ul className={cn("grid gap-2", wide && "sm:grid-cols-2")}>
										{house.networks.map((net) => {
											const { state, hosts, local } = networkState(
												role,
												net,
												hostNames,
											);
											return (
												<li
													key={net.id}
													data-testid="room"
													data-network-id={net.id}
													data-state={state}
													aria-current={
														net.id === hereNetworkId ? "location" : undefined
													}
													className={cn(
														"min-w-0 rounded-sm border px-3 py-2.5 transition-[background-color,border-color,opacity] motion-reduce:transition-none",
														ROOM_STATE[state],
													)}
												>
													<div className="text-[15px] leading-tight font-bold">
														{networkTitle(net)}
													</div>
													<div className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
														{net.cidr}
													</div>
													{net.description ? (
														<div className="text-xs text-muted-foreground">
															{net.description}
														</div>
													) : null}
													<div
														className={cn(
															"mt-1.5 text-[13px] leading-snug font-semibold",
															state === "full" || state === "part"
																? "text-role"
																: "text-muted-foreground",
														)}
													>
														{stateText(state, role, hosts, local)}
													</div>
													{here(net)}
												</li>
											);
										})}
									</ul>
								)}
							</div>
						</div>
					);
				})}
			</div>
			{everywhere.map((net) => {
				const { state } = networkState(role, net, hostNames);
				return (
					<div
						key={net.id}
						data-testid="road"
						data-network-id={net.id}
						data-state={state}
						className={cn(
							"mt-5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-md bg-[#242f2b] px-4 py-3 text-[#e8f0ec] dark:bg-[#0d1110]",
							state === "full" && "shadow-[0_0_0_3px_var(--role)]",
						)}
					>
						<span>
							<b className="text-white">{networkTitle(net)}</b>{" "}
							<span className="font-mono text-sm text-[#b5c6c0]">
								{net.cidr}
							</span>
							<span className="text-sm text-[#b5c6c0]">, every house</span>
						</span>
						<span className="text-sm text-[#cfe0d9]">
							{state === "full"
								? `${role} reaches every linked device`
								: `Linked devices keep their role here: ${role} reaches the same as at home`}
						</span>
						{here(net)}
					</div>
				);
			})}
			<MapLegend role={role} />
		</div>
	);
}

function MapLegend({ role }: { role: RoleOrGuest }) {
	const swatch = "inline-block h-3.5 w-[18px] rounded-[4px] border";
	return (
		<ul className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm text-muted-foreground">
			<li className="inline-flex items-center gap-2">
				<i className={cn(swatch, "border-role bg-role-soft")} />
				{role} reaches it
			</li>
			<li className="inline-flex items-center gap-2">
				<i className={cn(swatch, "stripes-part border-dashed border-role")} />
				Named hosts only
			</li>
			<li className="inline-flex items-center gap-2">
				<i className={cn(swatch, "bg-card")} />
				Devices on it reach each other
			</li>
			<li className="inline-flex items-center gap-2">
				<i className={cn(swatch, "bg-card opacity-55")} />
				Not reached
			</li>
			<li className="inline-flex items-center gap-2">
				<i className={cn(swatch, "stripes-closed")} />
				Isolated
			</li>
		</ul>
	);
}
