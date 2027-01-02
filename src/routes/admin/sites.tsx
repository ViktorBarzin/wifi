import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	Card,
	CardContent,
	NativeSelect,
	NativeSelectOption,
} from "@viktorbarzin/ui";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { app } from "#/app.config";
import { HouseArt } from "#/components/house-art";
import { PageError } from "#/components/page-error";
import { ErrorText, writeHeaders } from "#/components/registry";
import { StatusBadge } from "#/components/status-badge";
import { siteLabel } from "#/lib/access";
import { deviceKeys } from "#/lib/query-keys";
import {
	SITE_MANAGES,
	SITE_MODES,
	type SiteManage,
	type SiteMode,
} from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import {
	listSites,
	type SiteRow as SiteData,
	setSiteManage,
	setSiteMode,
} from "#/server/registry.functions";

/**
 * Each house's router status: syncing, or not syncing when its last sync is
 * over 10 minutes old (sync.site-status); and its mode, log or enforce
 * (role.site-mode), and whether the registry manages it or only observes it
 * (site.observe-only). A house whose router agent only observes cannot be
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
		return { realtime: status.realtime };
	},
	component: SitesPage,
	errorComponent: ({ error }) => <PageError title="Houses" error={error} />,
});

const MODE_TEXT: Record<SiteMode, string> = {
	log: "Log: allow and count what roles would block",
	enforce: "Enforce: refuse what roles do not allow",
};

const MANAGE_TEXT: Record<SiteManage, string> = {
	observe: "Observe: sightings and presence only",
	manage: "Manage: fixed addresses and role rules",
};

function SitesPage() {
	const { realtime } = Route.useLoaderData();
	const sites = useQuery({
		queryKey: deviceKeys.sites,
		queryFn: () => listSites(),
		// The stale flag depends on the clock, so refetch even with realtime on.
		refetchInterval: realtime ? 60_000 : app.pollMs,
	});
	return (
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Houses"
				description="Each house's router syncs with the registry. One that has not synced for 10 minutes is not syncing: its DHCP and roles keep running from what it applied last. Each house has its own mode."
			/>
			<ul className="grid gap-4 md:grid-cols-2" data-testid="sites">
				{(sites.data ?? []).map((site) => (
					<SiteCard key={site.id} site={site} />
				))}
			</ul>
		</>
	);
}

function SiteCard({ site }: { site: SiteData }) {
	const timeZone = useTimeZone();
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
	const label = siteLabel(site.id);
	return (
		<li data-testid="site-row" data-site={site.id} className="min-w-0">
			<Card className="h-full">
				<CardContent>
					<div className="flex items-start gap-4">
						<HouseArt variant="small" className="w-20 shrink-0 max-sm:hidden" />
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<h2 className="text-2xl font-bold">{label}</h2>
								<StatusBadge tone={site.stale ? "danger" : "success"}>
									<span data-testid="site-status">
										{site.stale ? "not syncing" : "syncing"}
									</span>
								</StatusBadge>
							</div>
							<p
								className="mt-1 text-sm text-muted-foreground"
								data-testid="site-last-sync"
							>
								last sync{" "}
								{site.lastSyncAt === null
									? "never"
									: formatWhen(site.lastSyncAt, timeZone)}
								, version {site.version}
							</p>
							<p className="mt-1 font-mono text-sm text-muted-foreground [overflow-wrap:anywhere]">
								{site.lanCidr}
								{site.poolStart && site.poolEnd
									? `, pool ${site.poolStart} to ${site.poolEnd}`
									: ""}
							</p>
							{site.haSite ? (
								<p className="text-sm text-muted-foreground">
									Runs presence for Home Assistant
								</p>
							) : null}
						</div>
					</div>
					<div className="mt-5 grid gap-4">
						<label
							htmlFor={`mode-${site.id}`}
							className="flex flex-col gap-1.5 text-[15px] font-bold"
						>
							Mode
							<NativeSelect
								className="w-full"
								id={`mode-${site.id}`}
								aria-label={`Mode of ${site.id}`}
								value={site.mode}
								disabled={mode.isPending}
								onChange={(event) => {
									const value = SITE_MODES.find(
										(m) => m === event.target.value,
									);
									if (value) mode.mutate(value);
								}}
							>
								{SITE_MODES.map((m) => (
									<NativeSelectOption key={m} value={m}>
										{MODE_TEXT[m]}
									</NativeSelectOption>
								))}
							</NativeSelect>
							<ErrorText error={mode.error} />
						</label>
						<label
							htmlFor={`manage-${site.id}`}
							className="flex flex-col gap-1.5 text-[15px] font-bold"
						>
							Management
							<NativeSelect
								className="w-full"
								id={`manage-${site.id}`}
								aria-label={`Management of ${site.id}`}
								value={site.manage}
								disabled={manage.isPending}
								onChange={(event) => {
									const value = SITE_MANAGES.find(
										(m) => m === event.target.value,
									);
									if (value) manage.mutate(value);
								}}
							>
								{SITE_MANAGES.map((m) => (
									<NativeSelectOption
										key={m}
										value={m}
										disabled={m === "manage" && !site.agentManages}
									>
										{MANAGE_TEXT[m]}
									</NativeSelectOption>
								))}
							</NativeSelect>
							{site.agentManages ? null : (
								<span className="text-sm font-normal text-muted-foreground">
									Observe only: its router only observes, and applies no fixed
									addresses or role rules.
								</span>
							)}
							<ErrorText error={manage.error} />
						</label>
					</div>
				</CardContent>
			</Card>
		</li>
	);
}
