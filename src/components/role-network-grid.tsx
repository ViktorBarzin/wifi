import { cn } from "@viktorbarzin/ui";
import { KeyGlyph, RingGlyph } from "#/components/icon";
import type { HostNames, SiteNetworkView, SiteSummary } from "#/lib/access";
import { ROLES_BY_ACCESS } from "#/lib/roles";
import {
	groupByHouse,
	type NetworkState,
	networkState,
	networkTitle,
} from "./house-map";

const CELL_LABEL: Record<Exclude<NetworkState, "isolated">, string> = {
	full: "Reaches, any port",
	part: "Named hosts only",
	local: "Devices on it",
	none: "No",
};

function Dot({ state }: { state: Exclude<NetworkState, "isolated"> }) {
	return (
		<i
			aria-hidden="true"
			className={cn(
				"inline-block rounded-full align-middle",
				state === "full" && "size-3.5 bg-role",
				state === "part" &&
					"size-3.5 bg-[linear-gradient(90deg,var(--role)_50%,transparent_50%)] shadow-[inset_0_0_0_2px_var(--role)]",
				state === "local" &&
					"size-3.5 shadow-[inset_0_0_0_2px_var(--muted-foreground)] opacity-70",
				state === "none" && "size-1.5 bg-border",
			)}
		/>
	);
}

/**
 * Who reaches each network: one row per network, grouped by house, one
 * column per role (access.site-networks). A guest network is one cell:
 * isolated for every role.
 */
export function RoleNetworkGrid({
	sites,
	networks,
	hostNames,
	hereNetworkId = null,
}: {
	sites: SiteSummary[];
	networks: SiteNetworkView[];
	hostNames: HostNames;
	hereNetworkId?: number | null;
}) {
	const { houses, everywhere } = groupByHouse(sites, networks);
	const groups = [
		...houses.map((h) => ({
			id: h.id,
			title:
				h.site?.manage === "observe" ? `${h.label}, observed only` : h.label,
			networks: h.networks,
		})),
		...(everywhere.length > 0
			? [{ id: "everywhere", title: "Every house", networks: everywhere }]
			: []),
	].filter((g) => g.networks.length > 0);
	const cols = ROLES_BY_ACCESS;
	return (
		<div data-testid="role-network-grid">
			<ul className="mb-3 flex flex-wrap gap-x-5 gap-y-2 text-sm text-muted-foreground">
				{(["full", "part", "local", "none"] as const).map((s) => (
					<li
						key={s}
						data-role="storage"
						className="inline-flex items-center gap-2"
					>
						<Dot state={s} />
						{CELL_LABEL[s]}
					</li>
				))}
				<li className="inline-flex items-center gap-2">
					<i className="stripes-closed inline-block h-3.5 w-[18px] rounded-[4px] border" />
					Isolated
				</li>
			</ul>
			<div className="relative -mx-1 overflow-x-auto px-1">
				<table className="w-full min-w-[620px] border-collapse text-sm">
					<thead>
						<tr className="border-b">
							<th
								scope="col"
								className="sticky left-0 z-10 bg-card py-2 pr-2 text-left font-bold"
							>
								Network
							</th>
							{cols.map((r) => (
								<th
									key={r}
									scope="col"
									data-role={r}
									className="px-1 py-2 text-center text-xs font-bold text-role"
								>
									<span className="inline-flex flex-col items-center gap-0.5">
										{r === "guest" ? <RingGlyph /> : <KeyGlyph />}
										{r}
									</span>
								</th>
							))}
						</tr>
					</thead>
					{groups.map((g) => (
						<tbody key={g.id} data-testid="grid-house" data-site={g.id}>
							<tr className="bg-muted">
								<th
									scope="rowgroup"
									colSpan={cols.length + 1}
									className="px-2 py-1.5 text-left text-xs font-bold text-muted-foreground"
								>
									{g.title}
								</th>
							</tr>
							{g.networks.map((net) => (
								<tr
									key={net.id}
									data-testid="grid-row"
									data-network-id={net.id}
									aria-current={
										net.id === hereNetworkId ? "location" : undefined
									}
									className={cn(
										"border-b last:border-b-0",
										net.id === hereNetworkId && "bg-warning-soft/60",
									)}
								>
									<th
										scope="row"
										className={cn(
											"sticky left-0 z-10 bg-card py-2.5 pr-2 text-left align-top",
											net.id === hereNetworkId &&
												"bg-linear-to-r from-warning-soft/60 to-warning-soft/60",
										)}
									>
										<span className="block font-bold">{networkTitle(net)}</span>
										<span className="block font-mono text-xs font-normal text-muted-foreground">
											{net.cidr}
										</span>
										{net.id === hereNetworkId ? (
											<span className="mt-1 block text-xs font-bold text-warning">
												This device is here
											</span>
										) : null}
									</th>
									{net.kind === "guest" ? (
										<td
											colSpan={cols.length}
											data-state="isolated"
											className="stripes-closed px-2 text-left text-muted-foreground italic"
										>
											Isolated: no role reaches it
										</td>
									) : (
										cols.map((r) => {
											const { state, hosts, local } = networkState(
												r,
												net,
												hostNames,
											);
											const s = state === "isolated" ? "none" : state;
											const label =
												s !== "part"
													? CELL_LABEL[s]
													: local
														? `${CELL_LABEL.local}, plus ${hosts.join(", ")}`
														: `${CELL_LABEL.part}: ${hosts.join(", ")}`;
											return (
												<td
													key={r}
													data-role={r}
													data-state={s}
													title={label}
													className="relative px-1 text-center"
												>
													<Dot state={s} />
													<span className="sr-only">
														{r}: {label}
													</span>
												</td>
											);
										})
									)}
								</tr>
							))}
						</tbody>
					))}
				</table>
			</div>
		</div>
	);
}
