import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
	Button,
	Card,
	CardContent,
	cn,
	Label,
	RadioGroup,
	RadioGroupItem,
	Textarea,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useId, useState } from "react";
import { z } from "zod";
import { EndDatePicker } from "#/components/end-date-picker";
import { Icon } from "#/components/icon";
import { NowAfterPanel } from "#/components/now-after-panel";
import { ErrorText, writeHeaders } from "#/components/registry";
import { endText, RequestTimeline } from "#/components/request-timeline";
import { RoleBadge } from "#/components/role-badge";
import { StatusBadge } from "#/components/status-badge";
import { TemporaryRole } from "#/components/temporary-role";
import { siteLabel } from "#/lib/access";
import { deviceKeys } from "#/lib/query-keys";
import {
	type DeviceSummary,
	fallbackAfterApproval,
	REQUEST_TEXT_MAX,
	type RoleRequestView,
} from "#/lib/registry";
import { ROLE_SUMMARY, ROLES, type Role } from "#/lib/roles";
import { formatEndDate, useTimeZone } from "#/lib/time-zone";
import { setOwnRole } from "#/server/registry.functions";
import {
	askForRole,
	type RequestPage,
	withdrawRoleRequest,
} from "#/server/requests.functions";
import { ASKABLE_ROLES, addsText } from "./-components/other-roles";
import {
	navQuery,
	pollMs,
	requestPageQuery,
	requireSignedIn,
} from "./-components/queries";

/**
 * Ask for a role (spec US9): pick a device (the one in use, or one you own),
 * a role with what it adds and what changes, how long, and a reason. An
 * admin decides and both sides hear by email. A newcomer (signed in, not let
 * in) asks only for the device they are on; approving lets them in too
 * (request.newcomer-admitted). The person's requests and their notes are
 * listed below (request.status-visible).
 */
export const Route = createFileRoute("/request")({
	validateSearch: z.object({
		device: z.string().uuid().optional().catch(undefined),
		role: z.enum(ROLES).optional().catch(undefined),
	}),
	loader: async ({ context }) => {
		const qc = context.queryClient;
		const nav = await qc.ensureQueryData(navQuery("/request"));
		requireSignedIn(nav);
		await qc.ensureQueryData(requestPageQuery);
	},
	component: RequestRoute,
});

function RequestRoute() {
	const nav = useQuery(navQuery("/request")).data;
	const page = useQuery({ ...requestPageQuery, refetchInterval: pollMs(nav) });
	const search = Route.useSearch();
	if (!page.data) return null;
	// A new link (Ask again, a role from another page) starts the form afresh.
	return (
		<RequestForm
			key={`${search.device ?? ""} ${search.role ?? ""}`}
			page={page.data}
		/>
	);
}

type Entry = RequestPage["devices"][number];

/** The device the form starts on: the one in the link when it may be asked for, else the first that may. */
function firstDevice(devices: Entry[], wanted: string | undefined): string {
	const ok = devices.filter((d) => d.blocked === null);
	return (
		ok.find((d) => d.device.id === wanted)?.device.id ?? ok[0]?.device.id ?? ""
	);
}

/** Asking for the role a device already has for good is refused (422), so that option is off. */
function hasForGood(device: DeviceSummary, role: Role): boolean {
	return device.role === role && device.roleEndsAt === null;
}

function RequestForm({ page }: { page: RequestPage }) {
	const timeZone = useTimeZone();
	const search = Route.useSearch();
	const queryClient = useQueryClient();
	const [deviceId, setDeviceId] = useState(() =>
		firstDevice(page.devices, search.device),
	);
	const entry = page.devices.find((d) => d.device.id === deviceId) ?? null;
	const [role, setRole] = useState<Role | null>(() =>
		search.role && !(entry && hasForGood(entry.device, search.role))
			? search.role
			: null,
	);
	const [endsAt, setEndsAt] = useState<string | null>(null);
	const [dateMissing, setDateMissing] = useState(false);
	const [reason, setReason] = useState("");
	const reasonId = useId();
	const [sent, setSent] = useState<RoleRequestView | null>(null);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: deviceKeys.all });

	const ask = useMutation({
		mutationFn: () =>
			askForRole({
				data: {
					deviceId,
					role: role as Role,
					reason: reason.trim() === "" ? null : reason.trim(),
					endsAt,
				},
				headers: writeHeaders(),
			}),
		onSuccess: (view) => {
			setSent(view);
			setRole(null);
			setEndsAt(null);
			setReason("");
		},
		onSettled: refresh,
	});
	const own = useMutation({
		mutationFn: (r: Role) =>
			setOwnRole({ data: { role: r }, headers: writeHeaders() }),
		onSuccess: () => setRole(null),
		onSettled: refresh,
	});

	const device = entry?.device ?? null;
	const from = device?.role ?? "guest";
	const open = entry?.openRequest ?? null;
	const openIsMine =
		open !== null && page.requests.some((r) => r.id === open.id);
	// The shortcut gives the role with no end date, so not while one is chosen.
	const ownShortcut =
		page.ownRole !== null &&
		role === page.ownRole &&
		endsAt === null &&
		!dateMissing &&
		entry?.here === true &&
		entry.blocked === null;

	const lead = page.newcomer
		? "You are signed in but not let in yet. Ask for a role for the device you are on. An admin decides; approving also lets you in."
		: "Pick a device and the role it needs. An admin decides, and we email you when they do. The role follows the device to every house and the tailnet.";

	return (
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Ask for a role"
				description={lead}
			/>
			{page.devices.length === 0 ? (
				<EmptyState
					icon={<Icon name="home" />}
					title="No device to ask for"
					text={
						<p data-testid="no-devices">
							{page.newcomer
								? "Open this page on the device that needs the role, while it is on a home Wi-Fi."
								: "Open this page on a device while it is on a home Wi-Fi, or claim one of yours first. Then it shows up here."}
						</p>
					}
				/>
			) : (
				<form
					data-testid="request-form"
					className="grid items-start gap-5 md:grid-cols-[minmax(0,1fr)_380px] md:gap-6"
					onSubmit={(event) => {
						event.preventDefault();
						if (role !== null && deviceId !== "") ask.mutate();
					}}
				>
					<Card>
						<CardContent className="flex flex-col gap-7">
							<fieldset data-testid="device-choice">
								<legend className="mb-2.5 text-[17px] font-bold">Device</legend>
								<RadioGroup
									aria-label="Device"
									name="device"
									value={deviceId}
									onValueChange={(next) => {
										const picked = page.devices.find(
											(d) => d.device.id === next,
										);
										if (!picked) return;
										setDeviceId(picked.device.id);
										setSent(null);
										if (role !== null && hasForGood(picked.device, role))
											setRole(null);
									}}
									className="grid gap-2.5 sm:grid-cols-2"
								>
									{page.devices.map((d) => (
										<DeviceOption key={d.device.id} entry={d} />
									))}
								</RadioGroup>
								{open ? (
									<p
										data-testid="replaces"
										className="mt-2.5 rounded-sm bg-warning-soft px-3 py-2 text-sm text-warning"
									>
										{openIsMine
											? "This replaces your open request"
											: `This replaces ${open.requesterName}'s open request`}
										: {open.role} {endText(open.endsAt, timeZone)}.
									</p>
								) : null}
							</fieldset>

							<fieldset data-testid="role-choice">
								<legend className="mb-2.5 text-[17px] font-bold">Role</legend>
								<RadioGroup
									aria-label="Role"
									name="role"
									value={role}
									onValueChange={(next) => {
										const picked = ASKABLE_ROLES.find((r) => r === next);
										if (!picked) return;
										setRole(picked);
										setSent(null);
									}}
									className="flex flex-col gap-2.5"
								>
									{ASKABLE_ROLES.map((r) => {
										const now = device !== null && hasForGood(device, r);
										return (
											<Label
												key={r}
												data-role={r}
												className={cn(
													"cursor-pointer items-start gap-3 rounded-lg border bg-card p-3.5 leading-normal font-normal transition-colors has-[:checked]:border-2 has-[:checked]:border-role has-[:checked]:bg-role-soft/40 has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-ring",
													now && "cursor-default bg-muted opacity-70",
												)}
											>
												<RadioGroupItem
													value={r}
													disabled={now}
													className="mt-1"
												/>
												<span className="min-w-0 text-[15px]">
													<span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
														<RoleBadge role={r} />
														<span>{ROLE_SUMMARY[r]}</span>
													</span>
													<span className="mt-1 block text-muted-foreground [overflow-wrap:anywhere]">
														{now
															? "Its role now"
															: addsText(from, r, page.hostNames)}
													</span>
												</span>
											</Label>
										);
									})}
								</RadioGroup>
							</fieldset>

							<EndDatePicker
								value={endsAt}
								onChange={setEndsAt}
								onDateMissing={setDateMissing}
							/>

							<div className="flex flex-col gap-2.5">
								<label htmlFor={reasonId}>
									<span className="text-[17px] font-bold">Reason</span>{" "}
									<span className="text-sm text-muted-foreground">
										optional, helps the admin decide
									</span>
								</label>
								<Textarea
									id={reasonId}
									name="reason"
									maxLength={REQUEST_TEXT_MAX}
									placeholder="What do you need it for?"
									value={reason}
									onChange={(event) => setReason(event.target.value)}
								/>
							</div>
						</CardContent>
					</Card>

					<Card className="md:sticky md:top-6">
						<CardContent className="flex flex-col gap-4">
							{device ? (
								<NowAfterPanel
									deviceLabel={device.label}
									from={from}
									fallbackNote={
										device.roleEndsAt !== null ? (
											<TemporaryRole
												role={device.role}
												endsAt={device.roleEndsAt}
												fallback={device.roleFallback}
											/>
										) : undefined
									}
									to={role}
									backTo={fallbackAfterApproval(device) ?? "guest"}
									endsAt={endsAt}
									hostNames={page.hostNames}
								/>
							) : null}
							{ownShortcut && page.ownRole ? (
								<div
									data-testid="own-role-shortcut"
									className="rounded-lg border bg-success-soft/60 p-3.5 text-[15px]"
								>
									<b>{page.ownRole}</b> is your own role. On this device you can
									give it yourself without asking, with no end date.
									<Button
										type="button"
										size="sm"
										variant="outline"
										className="mt-2.5 flex"
										disabled={own.isPending}
										onClick={() => page.ownRole && own.mutate(page.ownRole)}
									>
										Give it {page.ownRole} now
									</Button>
									<ErrorText error={own.error} />
								</div>
							) : null}
							{own.isSuccess ? (
								<p role="status" className="text-[15px] text-success">
									Done. {device?.label} has your role now, with no end date.
								</p>
							) : null}
							<Button
								type="submit"
								size="lg"
								disabled={
									role === null ||
									deviceId === "" ||
									dateMissing ||
									ask.isPending
								}
							>
								{open ? "Replace the request" : "Send request"}
							</Button>
							{sent ? (
								<p
									role="status"
									data-testid="request-sent"
									className="rounded-sm bg-success-soft px-3 py-2 text-[15px] text-success"
								>
									Sent: {sent.role} for {sent.deviceName}{" "}
									{endText(sent.endsAt, timeZone)}. It shows below until an
									admin decides.
								</p>
							) : null}
							<ErrorText error={ask.error} />
							<p className="text-sm text-muted-foreground">
								We email the admins now. You get an email when they decide.
							</p>
						</CardContent>
					</Card>
				</form>
			)}
			<MyRequests requests={page.requests} />
		</>
	);
}

function DeviceOption({ entry }: { entry: Entry }) {
	const timeZone = useTimeZone();
	const d = entry.device;
	const blocked = entry.blocked !== null;
	return (
		<Label
			data-testid="device-option"
			data-device-id={d.id}
			className={cn(
				"cursor-pointer items-start gap-3 rounded-lg border bg-card p-3.5 leading-normal font-normal transition-colors has-[:checked]:border-2 has-[:checked]:border-success has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-ring",
				blocked && "cursor-default bg-muted",
			)}
		>
			<RadioGroupItem value={d.id} disabled={blocked} className="mt-1" />
			<span className="flex min-w-0 flex-col gap-1.5 text-[15px]">
				<span className="flex flex-wrap items-center gap-2">
					<b className="[overflow-wrap:anywhere]">{d.label}</b>
					{entry.here ? (
						<StatusBadge tone="info" className="text-xs">
							This device
						</StatusBadge>
					) : null}
				</span>
				<span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
					<RoleBadge role={d.role} />
					{d.roleEndsAt !== null ? (
						<span data-testid="temporary-role">
							until {formatEndDate(d.roleEndsAt, timeZone)}, then{" "}
							{d.roleFallback ?? "guest"}
						</span>
					) : null}
					<span>
						{d.lastSite ? `at ${siteLabel(d.lastSite)}` : "not seen yet"}
					</span>
				</span>
				{entry.blocked ? (
					<span
						data-testid="device-blocked"
						className="text-sm text-muted-foreground first-letter:uppercase"
					>
						{entry.blocked}
					</span>
				) : null}
			</span>
		</Label>
	);
}

/** The person's requests, newest first, with each decision and note; an open one can be withdrawn. */
function MyRequests({ requests }: { requests: RoleRequestView[] }) {
	const queryClient = useQueryClient();
	const withdraw = useMutation({
		mutationFn: (requestId: number) =>
			withdrawRoleRequest({ data: { requestId }, headers: writeHeaders() }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	if (requests.length === 0) return null;
	return (
		<section data-testid="my-requests" className="mt-8 md:mt-10">
			<h2 className="mb-4 text-[28px]">Your requests</h2>
			<ul className="grid gap-4 md:grid-cols-2">
				{requests.map((r) => (
					<li key={r.id} data-testid="request-status" data-status={r.status}>
						<Card className="h-full">
							<CardContent>
								<RequestTimeline
									request={r}
									onWithdraw={
										withdraw.isPending ? undefined : () => withdraw.mutate(r.id)
									}
								/>
								{r.status !== "open" && r.deviceId ? (
									<Link
										to="/request"
										search={{ device: r.deviceId, role: r.role }}
										className="mt-3 inline-flex items-center gap-2 font-bold text-primary hover:underline"
									>
										Ask again
										<Icon name="arrow" size={18} />
									</Link>
								) : null}
							</CardContent>
						</Card>
					</li>
				))}
			</ul>
			<ErrorText error={withdraw.error} />
		</section>
	);
}
