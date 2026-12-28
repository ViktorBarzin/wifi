import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";

import { EmptyState } from "#/components/empty-state";
import { PageHeader } from "#/components/page-header";
import { deviceTitle, RenameForm } from "#/components/registry";
import { endText } from "#/components/request-timeline";
import { RoleBadge } from "#/components/role-badge";
import { TemporaryRole } from "#/components/temporary-role";
import { Badge } from "#/components/ui/badge";
import { Button } from "#/components/ui/button";
import { Card, CardLead, CardTitle } from "#/components/ui/card";
import { Icon } from "#/components/ui/icon";
import { siteLabel } from "#/lib/access";
import type {
	KnownDeviceView,
	RequestStatus,
	RoleRequestView,
} from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import {
	myRequestsQuery,
	navQuery,
	pollMs,
	requireMemberPage,
	thisDeviceQuery,
} from "./-components/queries";
import { Suggestions } from "./-components/suggestions";

/**
 * My devices: every device the person owns, at any house, with its role
 * (and end date when temporary, role.end-date), where it was last seen, its
 * open role request, rename (edit.owner-names-merges) and merges; then the
 * person's decided requests with their notes and "Ask again"
 * (request.status-visible). Members only.
 */
export const Route = createFileRoute("/devices")({
	loader: async ({ context }) => {
		const qc = context.queryClient;
		const nav = await qc.ensureQueryData(navQuery("/devices"));
		requireMemberPage(nav);
		await Promise.all([
			qc.ensureQueryData(thisDeviceQuery),
			qc.ensureQueryData(myRequestsQuery),
		]);
	},
	component: DevicesPage,
});

function DevicesPage() {
	const nav = useQuery(navQuery("/devices")).data;
	const page = useQuery({ ...thisDeviceQuery, refetchInterval: pollMs(nav) });
	const requests = useQuery({
		...myRequestsQuery,
		refetchInterval: pollMs(nav),
	});
	const data = page.data;
	if (!data || !nav) return null;
	const hereId = data.here?.device.id ?? null;
	const open = new Map(
		(requests.data ?? [])
			.filter((r) => r.status === "open" && r.deviceId !== null)
			.map((r) => [r.deviceId, r]),
	);
	const past = (requests.data ?? []).filter((r) => r.status !== "open");
	return (
		<>
			<PageHeader
				title="My devices"
				lead="Devices you own, at any house. Each keeps its role wherever it goes."
				actions={
					<Button asChild>
						<Link to="/request">
							Ask for a role
							<Icon name="arrow" size={18} />
						</Link>
					</Button>
				}
			/>
			<div className="grid items-start gap-5 md:grid-cols-[minmax(0,1fr)_360px] md:gap-6">
				<div className="flex min-w-0 flex-col gap-5 md:gap-6">
					{data.mine.length === 0 ? (
						<EmptyState art title="No devices yet">
							<p>
								Open this page on your phone or laptop while it is on a home
								Wi-Fi, then claim it on This device. It shows up here from then
								on.
							</p>
						</EmptyState>
					) : (
						<Card data-testid="my-devices" className="py-2 sm:py-2">
							<ul className="divide-y">
								{data.mine.map((device) => (
									<DeviceRow
										key={device.id}
										device={device}
										here={device.id === hereId}
										open={open.get(device.id) ?? null}
									/>
								))}
							</ul>
						</Card>
					)}
					{past.length > 0 ? <PastRequests requests={past} /> : null}
					<Suggestions
						suggestions={data.suggestions}
						personId={data.personId}
						admin={nav.admin}
					/>
				</div>
				<Card>
					<CardTitle>Missing a device?</CardTitle>
					<CardLead>
						A device shows up here once you open this site on it while it is on
						a home Wi-Fi, sign in and claim it on This device. It stays yours at
						every house.
					</CardLead>
					<p className="mt-4 rounded-lg bg-muted p-3.5 text-sm">
						Got a new phone? Claim it the same way. If it shows up as a possible
						duplicate of an old one, merge the two to carry the name and role
						across.
					</p>
				</Card>
			</div>
		</>
	);
}

function DeviceRow({
	device,
	here,
	open,
}: {
	device: KnownDeviceView;
	here: boolean;
	open: RoleRequestView | null;
}) {
	const timeZone = useTimeZone();
	const firstMac = device.macs[0]?.mac ?? device.id;
	return (
		<li
			data-testid="my-device"
			data-device-id={device.id}
			className="flex flex-col gap-2.5 py-5"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex min-w-0 flex-col gap-2">
					<div className="flex flex-wrap items-center gap-2">
						<h2 className="text-xl font-bold [overflow-wrap:anywhere]">
							{deviceTitle(device)}
						</h2>
						{here ? (
							<Badge tone="sky" className="text-xs">
								This device
							</Badge>
						) : null}
					</div>
					<span data-testid="my-device-role">
						<RoleBadge role={device.role} />
					</span>
				</div>
				<Button asChild size="sm" variant="outline">
					<Link to="/request" search={{ device: device.id }}>
						Ask for a role
					</Link>
				</Button>
			</div>
			<p className="text-[15px]">
				Last seen at{" "}
				<b>{device.lastSite ? siteLabel(device.lastSite) : "no house yet"}</b>,{" "}
				{device.lastSeenAt === null
					? "never"
					: formatWhen(device.lastSeenAt, timeZone)}
			</p>
			<p className="text-[15px]" data-testid="end-date-note">
				{device.roleEndsAt !== null ? (
					<TemporaryRole
						role={device.role}
						endsAt={device.roleEndsAt}
						fallback={device.roleFallback}
					/>
				) : (
					"No end date"
				)}
			</p>
			<p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
				{device.macs.map((m) => m.mac).join(", ")}
				{here ? " (this device)" : ""}
			</p>
			{open ? (
				<p
					data-testid="device-open-request"
					className="rounded-lg bg-honey/70 px-3.5 py-2.5 text-[15px]"
				>
					Open request: <b>{open.role}</b> {endText(open.endsAt, timeZone)},
					waiting for an admin, asked {formatWhen(open.askedAt, timeZone)}.
				</p>
			) : null}
			<RenameForm
				key={device.name ?? ""}
				deviceId={device.id}
				name={device.name}
				label={`Name of ${firstMac}`}
			/>
		</li>
	);
}

const STATUS: Record<
	Exclude<RequestStatus, "open">,
	{ label: string; tone: "green" | "clay" | "soft" }
> = {
	approved: { label: "Approved", tone: "green" },
	refused: { label: "Refused", tone: "clay" },
	replaced: { label: "Replaced", tone: "soft" },
	cancelled: { label: "Cancelled", tone: "soft" },
};

/** Decided requests, newest first, each with its note and a way to ask again. */
function PastRequests({ requests }: { requests: RoleRequestView[] }) {
	const timeZone = useTimeZone();
	return (
		<Card data-testid="past-requests">
			<CardTitle>Past requests</CardTitle>
			<ul className="mt-3 divide-y">
				{requests.map((r) => {
					const status = STATUS[r.status as Exclude<RequestStatus, "open">];
					const role =
						r.status === "approved" ? (r.approvedRole ?? r.role) : r.role;
					const ends = r.status === "approved" ? r.approvedEndsAt : r.endsAt;
					return (
						<li
							key={r.id}
							data-testid="request-status"
							data-status={r.status}
							className="flex flex-col gap-2 py-4 last:pb-0"
						>
							<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[15px]">
								<Badge tone={status.tone} className="text-xs">
									{status.label}
								</Badge>
								<b>{role}</b> {endText(ends, timeZone)} for{" "}
								<b className="[overflow-wrap:anywhere]">{r.deviceName}</b>
								<span className="text-sm text-muted-foreground">
									{r.decidedAt ? formatWhen(r.decidedAt, timeZone) : ""}
									{r.decidedBy &&
									(r.status === "approved" || r.status === "refused")
										? `, by ${r.decidedBy}`
										: ""}
								</span>
							</div>
							{r.note ? (
								<blockquote className="border-l-3 pl-3.5 text-[15px] text-muted-foreground [overflow-wrap:anywhere]">
									{r.note}
								</blockquote>
							) : null}
							{(r.status === "refused" || r.status === "cancelled") &&
							r.deviceId ? (
								<div>
									<Button asChild size="sm" variant="outline">
										<Link
											to="/request"
											search={{ device: r.deviceId, role: r.role }}
										>
											Ask again
										</Link>
									</Button>
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		</Card>
	);
}
