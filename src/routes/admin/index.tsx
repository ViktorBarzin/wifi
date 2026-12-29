import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { buttonVariants, Card, CardContent, cn } from "@viktorbarzin/ui";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useState, useSyncExternalStore } from "react";
import { app } from "#/app.config";
import { Icon } from "#/components/icon";
import { PageError } from "#/components/page-error";
import { deviceKeys } from "#/lib/query-keys";
import type { TailnetStatusView } from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import { getAccessMap } from "#/server/access-map.functions";
import {
	getTailnetStatus,
	listKnownDevices,
	listPeople,
	listSites,
} from "#/server/registry.functions";
import { DeviceDetail } from "./-components/device-detail";
import { type DeviceFilters, NO_FILTERS } from "./-components/device-filter";
import { DeviceFilterBar, DeviceList } from "./-components/device-list";

/**
 * Every Known device, grouped by the house it was seen at last, with search
 * and filters, and one device's details beside the list (under its row on a
 * phone), every field editable (edit.admin-all). Admins only: the admin
 * check runs inside getAdminOverview and every registry function; a
 * non-admin sees the "admins only" error.
 */
export const Route = createFileRoute("/admin/")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({ data: { returnTo: "/admin" } });
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		await getAdminOverview();
		await Promise.all([
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.known,
				queryFn: () => listKnownDevices(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.people,
				queryFn: () => listPeople(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.sites,
				queryFn: () => listSites(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.accessMap,
				queryFn: () => getAccessMap(),
			}),
		]);
		return { realtime: status.realtime };
	},
	component: DevicesPage,
	errorComponent: ({ error }) => (
		<PageError title="All devices" error={error} />
	),
});

const WIDE = "(min-width: 1024px)";

/** True on a wide screen, where the details sit beside the list; the server renders the wide layout. */
function useWide(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const query = window.matchMedia(WIDE);
			query.addEventListener("change", onChange);
			return () => query.removeEventListener("change", onChange);
		},
		() => window.matchMedia(WIDE).matches,
		() => true,
	);
}

function DevicesPage() {
	const { realtime } = Route.useLoaderData();
	const poll = realtime ? false : app.pollMs;
	const devices = useQuery({
		queryKey: deviceKeys.known,
		queryFn: () => listKnownDevices(),
		refetchInterval: poll,
	});
	const people = useQuery({
		queryKey: deviceKeys.people,
		queryFn: () => listPeople(),
		refetchInterval: poll,
	});
	const sites = useQuery({
		queryKey: deviceKeys.sites,
		queryFn: () => listSites(),
		refetchInterval: poll,
	});
	const access = useQuery({
		queryKey: deviceKeys.accessMap,
		queryFn: () => getAccessMap(),
		refetchInterval: poll,
	});
	// Polled even with realtime on: the push loop writes no registry event.
	const tailnet = useQuery({
		queryKey: deviceKeys.tailnet,
		queryFn: () => getTailnetStatus(),
		refetchInterval: app.pollMs,
	});
	const [filters, setFilters] = useState<DeviceFilters>(NO_FILTERS);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const wide = useWide();

	const list = devices.data ?? [];
	const siteList = sites.data ?? [];
	const siteOrder = siteList.map((s) => s.id);
	const houses = new Set(list.flatMap((d) => (d.lastSite ? [d.lastSite] : [])));
	const selected = list.find((d) => d.id === selectedId) ?? null;
	const detail = selected ? (
		<DeviceDetail
			key={selected.id}
			device={selected}
			people={people.data ?? []}
			hostNames={access.data?.hostNames ?? {}}
			tailnet={tailnet.data ?? null}
			sites={siteList}
			onClose={() => setSelectedId(null)}
		/>
	) : null;

	return (
		<div data-testid="admin-home">
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="All devices"
				description={
					<>
						{list.length} device{list.length === 1 ? "" : "s"} across{" "}
						{houses.size} house{houses.size === 1 ? "" : "s"}. Pick one to see
						its role, owner, open ports and what its role would block. A device
						with no role is a guest at every house.
					</>
				}
				actions={
					<Link
						to="/admin/requests"
						className={cn(
							buttonVariants({ variant: "outline" }),
							"max-md:min-h-11",
						)}
					>
						Role requests
						<Icon name="arrow" />
					</Link>
				}
			/>
			{tailnet.data ? <TailnetPushFailing status={tailnet.data} /> : null}
			<DeviceFilterBar
				filters={filters}
				onChange={setFilters}
				houses={[
					...siteOrder,
					...[...houses].filter((h) => !siteOrder.includes(h)),
				]}
				people={people.data ?? []}
			/>
			{devices.isError ? (
				<p role="alert" className="text-destructive">
					Could not load the devices.
				</p>
			) : (
				<div className="grid items-start gap-5 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
					<DeviceList
						devices={list}
						selectedId={selectedId}
						onSelect={setSelectedId}
						filters={filters}
						siteOrder={siteOrder}
						detail={wide ? undefined : detail}
					/>
					{wide ? (
						<div className="sticky top-6 max-h-[calc(100vh-3rem)] min-w-0 overflow-y-auto rounded-xl">
							{detail ?? (
								<Card>
									<CardContent className="text-[15px] text-muted-foreground">
										Pick a device to see and change its name, role, owner,
										tailnet node and fixed addresses, its open ports, what its
										role would block and what it reaches.
									</CardContent>
								</Card>
							)}
						</div>
					) : null}
				</div>
			)}
		</div>
	);
}

/**
 * Shown while the tailnet push's last pass failed (role.tailnet). Headscale
 * checks the whole policy, so one refused role grant holds back every role
 * and link change until the role, the link or the base policy changes.
 */
function TailnetPushFailing({ status }: { status: TailnetStatusView }) {
	const timeZone = useTimeZone();
	if (status.lastError === null) return null;
	return (
		<Card
			role="alert"
			className="mb-4 border-destructive/30 bg-destructive/10"
			data-testid="tailnet-push-failing"
		>
			<CardContent className="flex items-start gap-3 text-[15px]">
				<Icon name="alert" className="mt-0.5 text-destructive" />
				<p>
					The tailnet push failed at{" "}
					{status.lastErrorAt === null
						? "never"
						: formatWhen(status.lastErrorAt, timeZone)}
					: {status.lastError}. The tailnet keeps{" "}
					{status.lastInSyncAt === null
						? "the policy it had before the registry's first push"
						: `the policy from ${formatWhen(status.lastInSyncAt, timeZone)}`}
					, so no role or link change reaches it until this clears.
				</p>
			</CardContent>
		</Card>
	);
}
