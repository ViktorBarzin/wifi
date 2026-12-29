import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
	Card,
	CardContent,
	CardDescription,
	CardTitle,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useState } from "react";
import { EveryRoleTable } from "#/components/every-role-table";
import { HouseMap, networkTitle } from "#/components/house-map";
import { Icon } from "#/components/icon";
import { RoleBadge } from "#/components/role-badge";
import { RoleChips } from "#/components/role-chips";
import { RoleNetworkGrid } from "#/components/role-network-grid";
import { addsNothing, type RoleOrGuest } from "#/lib/access";
import { ROLE_SUMMARY } from "#/lib/roles";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import type { AccessMapPage } from "#/server/access-map.functions";
import {
	accessMapQuery,
	navQuery,
	pollMs,
	requireMemberPage,
} from "./-components/queries";

/**
 * Roles and networks (spec US10): pick a role and the house map lights what
 * it reaches (access.site-networks), every role by name
 * (access.role-reaches-by-name), and who reaches each network, from the
 * networks last read from the address inventory
 * (access.networks-from-inventory), with this device's network marked.
 * Members only.
 */
export const Route = createFileRoute("/access")({
	loader: async ({ context }) => {
		const qc = context.queryClient;
		const nav = await qc.ensureQueryData(navQuery("/access"));
		requireMemberPage(nav);
		await qc.ensureQueryData(accessMapQuery);
	},
	component: AccessPage,
});

function AccessPage() {
	const nav = useQuery(navQuery("/access")).data;
	const map = useQuery({ ...accessMapQuery, refetchInterval: pollMs(nav) });
	if (!map.data) return null;
	return <AccessMap page={map.data} />;
}

function AccessMap({ page }: { page: AccessMapPage }) {
	const timeZone = useTimeZone();
	const device = page.here.device;
	const [role, setRole] = useState<RoleOrGuest>(device?.role ?? "guest");
	const hereNet =
		page.networks.find((n) => n.id === page.here.networkId) ?? null;
	const read = page.sync.lastReadAt;
	return (
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Roles and networks"
				description="A role is a key. Every device, with or without one, reaches the basics: the sign-in page, the log collector and the web gateway. The role decides what else it reaches, at every house and on the tailnet."
			/>
			<div className="flex flex-col gap-5 md:gap-6">
				<SyncNote page={page} />
				<Card data-testid="role-picker">
					<CardContent>
						<CardTitle role="heading" aria-level={2}>
							Pick a role to see what it reaches
						</CardTitle>
						<div className="mt-4">
							<RoleChips value={role} onChange={setRole} />
						</div>
						<p
							data-testid="role-summary"
							data-role={role}
							className="mt-4 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border px-3.5 py-2.5 text-[15px]"
						>
							<RoleBadge role={role} />
							<b>{ROLE_SUMMARY[role]}.</b>
							{addsNothing(role) ? "Reaches the basics only." : null}
							{device ? (
								<span className="text-muted-foreground">
									{device.label} is {device.role ?? "a guest"} today.
								</span>
							) : null}
						</p>
						<div className="mt-5">
							{page.networks.length === 0 ? (
								<NoNetworks />
							) : (
								<HouseMap
									sites={page.sites}
									networks={page.networks}
									role={role}
									hostNames={page.hostNames}
									hereNetworkId={page.here.networkId}
									hereLabel={device?.label}
								/>
							)}
						</div>
					</CardContent>
				</Card>
				<Card>
					<CardContent>
						<CardTitle role="heading" aria-level={2}>
							Every role
						</CardTitle>
						<CardDescription>
							What each role adds to the basics, the same at every house and on
							the tailnet.
						</CardDescription>
						<div className="mt-3">
							<EveryRoleTable hostNames={page.hostNames} />
						</div>
					</CardContent>
				</Card>
				<Card data-testid="access-grid">
					<CardContent>
						<CardTitle role="heading" aria-level={2}>
							Who reaches each network
						</CardTitle>
						<CardDescription>
							{hereNet ? (
								<span data-testid="here-network">
									You are on {networkTitle(hereNet)}{" "}
									<span className="font-mono text-sm">{hereNet.cidr}</span>
									{hereNet.siteName ? ` at ${hereNet.siteName}` : ""}.
								</span>
							) : page.here.ip ? (
								`Your address, ${page.here.ip}, is on none of the networks below.`
							) : null}
						</CardDescription>
						<div className="mt-4">
							{page.networks.length === 0 ? (
								<NoNetworks />
							) : (
								<RoleNetworkGrid
									sites={page.sites}
									networks={page.networks}
									hostNames={page.hostNames}
									hereNetworkId={page.here.networkId}
								/>
							)}
						</div>
						<p
							data-testid="networks-read-at"
							className="mt-4 text-sm text-muted-foreground"
						>
							{read
								? `Networks read from the address inventory ${formatWhen(read, timeZone)}.`
								: "The networks have not been read from the address inventory yet."}
						</p>
					</CardContent>
				</Card>
			</div>
		</>
	);
}

function NoNetworks() {
	return (
		<EmptyState
			title="No networks read yet"
			text={
				<p>
					The networks of each house come from the address inventory. They show
					here after the first read, which runs every 30 minutes.
				</p>
			}
		/>
	);
}

/** A warning when the last read failed: the page shows the read before (access.networks-from-inventory). */
function SyncNote({ page }: { page: AccessMapPage }) {
	const timeZone = useTimeZone();
	const { lastError, lastErrorAt } = page.sync;
	if (lastError === null) return null;
	return (
		<Card
			role="alert"
			data-testid="networks-read-failed"
			className="border-warning-soft bg-warning-soft/60"
		>
			<CardContent className="flex items-start gap-3">
				<Icon name="alert" className="mt-0.5 shrink-0 text-warning" />
				<p className="text-[15px]">
					The last read of the networks failed
					{lastErrorAt ? ` at ${formatWhen(lastErrorAt, timeZone)}` : ""}:{" "}
					{lastError}.{" "}
					{page.networks.length > 0
						? "This page shows the networks from the read before."
						: ""}
				</p>
			</CardContent>
		</Card>
	);
}
