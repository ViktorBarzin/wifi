import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";

import { app } from "#/app.config";
import { AdminError } from "#/components/admin-nav";
import { ErrorText, formatSeen, writeHeaders } from "#/components/registry";
import { deviceKeys } from "#/lib/query-keys";
import {
	SITE_MANAGES,
	SITE_MODES,
	type SiteManage,
	type SiteMode,
} from "#/lib/registry";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import {
	listSites,
	type SiteRow as SiteData,
	setSiteManage,
	setSiteMode,
} from "#/server/registry.functions";

/**
 * Each site's router status: syncing, or not syncing when its last sync is
 * over 10 minutes old (sync.site-status); and its mode, log or enforce
 * (role.site-mode), and whether the registry manages it or only observes it
 * (site.observe-only). A site whose router agent only observes cannot be
 * switched to managed. Admins only.
 */
export const Route = createFileRoute("/admin/sites")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({
			data: { returnTo: "/admin/sites" },
		});
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		await getAdminOverview();
		await context.queryClient.ensureQueryData({
			queryKey: deviceKeys.sites,
			queryFn: () => listSites(),
		});
		return { status };
	},
	component: SitesPage,
	errorComponent: ({ error }) => <AdminError title="Sites" error={error} />,
});

const MODE_TEXT: Record<SiteMode, string> = {
	log: "log: allow and count what roles would block",
	enforce: "enforce: reject what roles do not allow",
};

const MANAGE_TEXT: Record<SiteManage, string> = {
	observe: "observe: sightings and presence only",
	manage: "manage: reservations and role rules",
};

function SitesPage() {
	const { status } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({ queryClient, enabled: status.realtime });
	const sites = useQuery({
		queryKey: deviceKeys.sites,
		queryFn: () => listSites(),
		// The stale flag depends on the clock, so refetch even with realtime on.
		refetchInterval: status.realtime ? 60_000 : app.pollMs,
	});
	return (
		<main className="mx-auto flex max-w-5xl flex-col gap-4 p-4 sm:p-6">
			<h1 className="text-2xl font-semibold">Sites</h1>
			<p className="text-sm text-muted-foreground">
				A site whose router has not synced for 10 minutes is not syncing: its
				DHCP and roles keep running from what it last applied. Each site has its
				own mode.
			</p>
			<div className="overflow-x-auto">
				<table className="w-full text-left text-sm" data-testid="sites">
					<thead className="text-muted-foreground">
						<tr>
							<th className="p-2 font-medium">Site</th>
							<th className="p-2 font-medium">Router</th>
							<th className="p-2 font-medium">Mode</th>
							<th className="p-2 font-medium">Managed</th>
						</tr>
					</thead>
					<tbody>
						{(sites.data ?? []).map((site) => (
							<SiteRow key={site.id} site={site} />
						))}
					</tbody>
				</table>
			</div>
		</main>
	);
}

function SiteRow({ site }: { site: SiteData }) {
	const queryClient = useQueryClient();
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: deviceKeys.all });
	const mode = useMutation({
		mutationFn: (value: SiteMode) =>
			setSiteMode({
				data: { site: site.id, mode: value },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	const manage = useMutation({
		mutationFn: (value: SiteManage) =>
			setSiteManage({
				data: { site: site.id, manage: value },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	return (
		<tr
			className="border-t align-top"
			data-testid="site-row"
			data-site={site.id}
		>
			<td className="p-2">
				<div className="font-medium">{site.id}</div>
				<div className="font-mono text-xs text-muted-foreground">
					{site.lanCidr}
					{site.poolStart && site.poolEnd
						? `, pool ${site.poolStart} to ${site.poolEnd}`
						: ""}
				</div>
				{site.haSite ? (
					<div className="text-xs text-muted-foreground">runs presence</div>
				) : null}
			</td>
			<td className="p-2">
				<div
					data-testid="site-status"
					className={site.stale ? "font-medium text-destructive" : ""}
				>
					{site.stale ? "not syncing" : "syncing"}
				</div>
				<div
					className="text-xs text-muted-foreground"
					data-testid="site-last-sync"
				>
					last sync {formatSeen(site.lastSyncAt)}, version {site.version}
				</div>
			</td>
			<td className="p-2">
				<select
					aria-label={`Mode of ${site.id}`}
					className="h-8 rounded-md border bg-background px-2"
					value={site.mode}
					disabled={mode.isPending}
					onChange={(event) => {
						const value = SITE_MODES.find((m) => m === event.target.value);
						if (value) mode.mutate(value);
					}}
				>
					{SITE_MODES.map((m) => (
						<option key={m} value={m}>
							{MODE_TEXT[m]}
						</option>
					))}
				</select>
				<ErrorText error={mode.error} />
			</td>
			<td className="p-2">
				<select
					aria-label={`Management of ${site.id}`}
					className="h-8 rounded-md border bg-background px-2"
					value={site.manage}
					disabled={manage.isPending}
					onChange={(event) => {
						const value = SITE_MANAGES.find((m) => m === event.target.value);
						if (value) manage.mutate(value);
					}}
				>
					{SITE_MANAGES.map((m) => (
						<option
							key={m}
							value={m}
							disabled={m === "manage" && !site.agentManages}
						>
							{MANAGE_TEXT[m]}
						</option>
					))}
				</select>
				{site.agentManages ? null : (
					<div className="text-xs text-muted-foreground">
						its router only observes: it applies no reservations or role rules
					</div>
				)}
				<ErrorText error={manage.error} />
			</td>
		</tr>
	);
}
