import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
	buttonVariants,
	Card,
	CardContent,
	CardDescription,
	CardTitle,
	cn,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { Icon } from "#/components/icon";
import { deviceTitle, RenameForm } from "#/components/registry";
import { endText } from "#/components/request-timeline";
import { RoleBadge } from "#/components/role-badge";
import { StatusBadge } from "#/components/status-badge";
import { TemporaryRole } from "#/components/temporary-role";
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
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="My devices"
				description="Devices you own, at any house. Each keeps its role wherever it goes."
				actions={
					<Link
						to="/request"
						className={cn(buttonVariants(), "max-md:min-h-11")}
					>
						Ask for a role
						<Icon name="arrow" size={18} />
					</Link>
				}
			/>
			<div className="grid items-start gap-5 md:grid-cols-[minmax(0,1fr)_360px] md:gap-6">
				<div className="flex min-w-0 flex-col gap-5 md:gap-6">
					{data.mine.length === 0 ? (
						<EmptyState
							icon={<Icon name="home" />}
							title="No devices yet"
							text={
								<p>
									Open this page on your phone or laptop while it is on a home
									Wi-Fi, then claim it on This device. It shows up here from
									then on.
								</p>
							}
						/>
					) : (
						<Card data-testid="my-devices" className="py-2 sm:py-2">
							<CardContent>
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
							</CardContent>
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
					<CardContent>
						<CardTitle role="heading" aria-level={2}>
							Missing a device?
						</CardTitle>
						<CardDescription>
							A device shows up here once you open this site on it while it is
							on a home Wi-Fi, sign in and claim it on This device. It stays
							yours at every house.
						</CardDescription>
						<p className="mt-4 rounded-lg bg-muted p-3.5 text-sm">
							Got a new phone? Claim it the same way. If it shows up as a
							possible duplicate of an old one, merge the two to carry the name
							and role across.
						</p>
					</CardContent>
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
							<StatusBadge tone="info" className="text-xs">
								This device
							</StatusBadge>
						) : null}
					</div>
					<span data-testid="my-device-role">
						<RoleBadge role={device.role} />
					</span>
				</div>
				<Link
					to="/request"
					search={{ device: device.id }}
					className={cn(
						buttonVariants({ variant: "outline", size: "sm" }),
						"max-md:min-h-11",
					)}
				>
					Ask for a role
				</Link>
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
					className="rounded-lg bg-warning-soft/70 px-3.5 py-2.5 text-[15px]"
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
	{ label: string; tone: "success" | "danger" | "muted" }
> = {
	approved: { label: "Approved", tone: "success" },
	refused: { label: "Refused", tone: "danger" },
	replaced: { label: "Replaced", tone: "muted" },
	cancelled: { label: "Cancelled", tone: "muted" },
};

/** Decided requests, newest first, each with its note and a way to ask again. */
function PastRequests({ requests }: { requests: RoleRequestView[] }) {
	const timeZone = useTimeZone();
	return (
		<Card data-testid="past-requests">
			<CardContent>
				<CardTitle role="heading" aria-level={2}>
					Past requests
				</CardTitle>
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
									<StatusBadge tone={status.tone} className="text-xs">
										{status.label}
									</StatusBadge>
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
										<Link
											to="/request"
											search={{ device: r.deviceId, role: r.role }}
											className={cn(
												buttonVariants({
													variant: "outline",
													size: "sm",
												}),
												"max-md:min-h-11",
											)}
										>
											Ask again
										</Link>
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			</CardContent>
		</Card>
	);
}
