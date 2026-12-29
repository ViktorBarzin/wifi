import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, cn, Input } from "@viktorbarzin/ui";
import { type ReactNode, useState } from "react";
import { Icon } from "#/components/icon";
import { NativeSelect } from "#/components/native-select";
import {
	ErrorText,
	RenameForm,
	RoleSelect,
	writeHeaders,
} from "#/components/registry";
import { RoleReachList } from "#/components/role-reach-list";
import { type HostNames, siteLabel } from "#/lib/access";
import { portUrl } from "#/lib/ports";
import { deviceKeys } from "#/lib/query-keys";
import type {
	KnownDeviceView,
	PersonView,
	PortCheckView,
	SiteView,
	TailnetStatusView,
} from "#/lib/registry";
import type { Role } from "#/lib/roles";
import { formatEndDate, formatWhen, useTimeZone } from "#/lib/time-zone";
import {
	deleteKnownDevice,
	setKnownDeviceOwner,
	setKnownDeviceReservation,
	setKnownDeviceRole,
	setKnownDeviceTailnetNode,
} from "#/server/registry.functions";
import { deviceLabel, roleNote, wouldBlockTotal } from "./device-filter";

/** A label and its value, as one row of the detail's list. */
function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<>
			<dt className="pt-2.5 text-[15px] text-muted-foreground">{label}</dt>
			<dd className="min-w-0 pt-1.5">{children}</dd>
		</>
	);
}

function Section({
	title,
	testId,
	children,
}: {
	title: string;
	testId?: string;
	children: ReactNode;
}) {
	return (
		<section data-testid={testId} className="mt-6 border-t pt-5">
			<h3 className="mb-2.5 text-lg font-bold">{title}</h3>
			{children}
		</section>
	);
}

/**
 * Everything the registry holds about one Known device, each field editable
 * (edit.admin-all): name, role (a temporary role says a change here cancels
 * its end date, role.hand-change-cancels-end), owner, tailnet node,
 * reservations at managed houses, open ports, would-block counts, its open
 * request and what its role reaches now.
 */
export function DeviceDetail({
	device,
	people,
	hostNames,
	tailnet,
	sites,
	onClose,
}: {
	device: KnownDeviceView;
	people: PersonView[];
	hostNames: HostNames;
	tailnet: TailnetStatusView | null;
	/** Every site; reservations are edited at the managed ones. */
	sites: SiteView[];
	onClose?: () => void;
}) {
	const timeZone = useTimeZone();
	const queryClient = useQueryClient();
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: deviceKeys.all });
	const key = device.macs[0]?.mac ?? device.id;
	const role = useMutation({
		mutationFn: (value: Role | null) =>
			setKnownDeviceRole({
				data: { deviceId: device.id, role: value },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	const owner = useMutation({
		mutationFn: (ownerId: string | null) =>
			setKnownDeviceOwner({
				data: { deviceId: device.id, ownerId },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	const remove = useMutation({
		mutationFn: () =>
			deleteKnownDevice({
				data: { deviceId: device.id },
				headers: writeHeaders(),
			}),
		onSuccess: () => onClose?.(),
		onSettled: refresh,
	});
	const site = sites.find((s) => s.id === device.lastSite) ?? null;
	const managed = sites.filter((s) => s.manage === "manage");
	const blocked = wouldBlockTotal(device);
	const hostnames = [
		...new Set(
			device.sightings.flatMap((s) => (s.hostname ? [s.hostname] : [])),
		),
	];
	return (
		<section
			data-testid="device-detail"
			data-device-id={device.id}
			aria-label={`Details of ${deviceLabel(device)}`}
			className="min-w-0 rounded-xl border bg-card p-5 shadow-[0_2px_3px_#312f1b05] sm:px-7 sm:py-6"
		>
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<h2
						className="text-2xl font-bold [overflow-wrap:anywhere]"
						data-testid="device-title"
					>
						{device.name ?? "Unnamed device"}
					</h2>
					<p
						className="mt-1 text-sm text-muted-foreground"
						data-testid="last-seen"
					>
						{device.lastSite === null
							? `Not seen yet, added ${formatWhen(device.createdAt, timeZone)}`
							: `Last seen at ${siteLabel(device.lastSite)}, ${formatWhen(device.lastSeenAt ?? device.updatedAt, timeZone)}`}
					</p>
				</div>
				{onClose ? (
					<Button
						className="max-md:min-h-11 max-md:min-w-11"
						variant="ghost"
						size="icon-sm"
						aria-label="Close details"
						onClick={onClose}
					>
						<Icon name="close" />
					</Button>
				) : null}
			</div>

			<dl className="mt-4 grid grid-cols-1 gap-x-4 sm:grid-cols-[120px_minmax(0,1fr)]">
				<Field label="Name">
					<RenameForm
						key={device.name ?? ""}
						deviceId={device.id}
						name={device.name}
						label={`Name of ${key}`}
					/>
					{hostnames.length > 0 ? (
						<p className="text-sm text-muted-foreground">
							Announces itself as {hostnames.map((h) => `"${h}"`).join(", ")}
						</p>
					) : null}
				</Field>
				<Field label="Role">
					<RoleSelect
						label={`Role of ${key}`}
						value={device.role}
						disabled={role.isPending}
						onChange={(value) => role.mutate(value)}
					/>
					<p
						className="mt-1.5 text-sm text-muted-foreground"
						data-testid="role-note"
					>
						{roleNote(device, timeZone)}
					</p>
					<ErrorText error={role.error} />
				</Field>
				<Field label="Owner">
					<NativeSelect
						aria-label={`Owner of ${key}`}
						className="w-auto max-w-64 min-w-40"
						value={device.owner?.id ?? ""}
						disabled={owner.isPending}
						onChange={(event) =>
							owner.mutate(
								event.target.value === "" ? null : event.target.value,
							)
						}
					>
						<option value="">No owner</option>
						{people.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</NativeSelect>
					<p
						className="mt-1.5 text-sm text-muted-foreground"
						data-testid="owner-line"
					>
						{device.owner ? `${device.owner.name}'s device` : "Nobody owns it"}
					</p>
					<ErrorText error={owner.error} />
				</Field>
				<Field label="House">
					<p className="pt-1">
						{device.lastSite === null
							? "Not seen yet"
							: siteLabel(device.lastSite)}
						{site?.manage === "observe" ? (
							<span className="text-sm text-muted-foreground">
								{" "}
								(observed only)
							</span>
						) : null}
					</p>
				</Field>
				<Field label="Tailnet">
					<TailnetForm
						key={device.tailnetNodeId ?? "none"}
						deviceId={device.id}
						nodeId={device.tailnetNodeId}
						label={`Tailnet node of ${key}`}
					/>
					<p
						className="mt-1.5 text-sm text-muted-foreground"
						data-testid="tailnet-line"
					>
						{device.tailnetNodeId === null
							? "Not linked to a tailnet node"
							: `Linked to tailnet node ${device.tailnetNodeId}`}
						{device.tailnetMissing ? (
							<span className="text-destructive">, not in Headscale</span>
						) : null}
						{device.tailnetNodeId !== null && tailnet?.lastError ? (
							<span className="text-destructive">
								. The tailnet push is failing, so a change here waits
							</span>
						) : null}
					</p>
				</Field>
				{device.openRequest ? (
					<Field label="Open request">
						<p className="pt-1" data-testid="open-request">
							{device.openRequest.role}{" "}
							{device.openRequest.endsAt === null
								? "with no end date"
								: `until ${formatEndDate(device.openRequest.endsAt, timeZone)}`}
							.{" "}
							<Link
								to="/admin/requests"
								hash={`request-${device.openRequest.id}`}
								className="font-bold text-primary underline underline-offset-4"
							>
								Decide it
							</Link>
						</p>
					</Field>
				) : null}
				<Field label="MAC">
					<ul className="pt-1 font-mono text-sm">
						{device.macs.map((m) => (
							<li key={m.mac}>
								{m.mac}
								{m.extender ? (
									<span className="font-sans text-muted-foreground">
										{" "}
										made by {m.extender}
									</span>
								) : null}
							</li>
						))}
					</ul>
				</Field>
			</dl>

			<Section title="Seen at">
				{device.sightings.length === 0 ? (
					<p className="text-[15px] text-muted-foreground">No sightings.</p>
				) : (
					<ul
						className="flex flex-col gap-1 text-[15px]"
						data-testid="sightings"
					>
						{device.sightings.map((s) => (
							<li key={`${s.mac}-${s.site}`}>
								{siteLabel(s.site)}{" "}
								<span className="font-mono text-sm">{s.ip}</span>
								{s.hostname ? ` "${s.hostname}"` : ""}
								<span className="text-sm text-muted-foreground">
									, {formatWhen(s.lastSeenAt, timeZone)}
								</span>
							</li>
						))}
					</ul>
				)}
			</Section>

			<Section title="Fixed addresses" testId="reservations">
				{device.reservations.length > 0 ? (
					<ul className="mb-2 flex flex-col gap-1 text-[15px]">
						{device.reservations.map((r) => (
							<li key={`${r.mac}-${r.site}`}>
								{siteLabel(r.site)}{" "}
								<span className="font-mono text-sm">{r.ip ?? "pending"}</span>
								<span className="text-sm text-muted-foreground">
									{" "}
									{r.ip === null ? "(no free address yet), " : ""}for {r.mac},
									set by the {r.source}
								</span>
							</li>
						))}
					</ul>
				) : (
					<p className="mb-2 text-[15px] text-muted-foreground">
						No fixed address. It gets one from the pool.
					</p>
				)}
				{device.macs.flatMap((m) =>
					managed.map((s) => {
						const ip =
							device.reservations.find(
								(r) => r.mac === m.mac && r.site === s.id,
							)?.ip ?? null;
						return (
							<ReservationForm
								key={`${m.mac}-${s.id}-${ip ?? ""}`}
								mac={m.mac}
								site={s.id}
								ip={ip}
								showMac={device.macs.length > 1}
							/>
						);
					}),
				)}
			</Section>

			<Section title="Open ports" testId="ports">
				{device.ports.length === 0 ? (
					<p className="text-[15px] text-muted-foreground">Not checked yet.</p>
				) : (
					device.ports.map((check) => (
						<PortCheck
							key={check.mac}
							check={check}
							showIp={device.ports.length > 1}
						/>
					))
				)}
			</Section>

			<Section title="Its role would block" testId="would-block">
				{blocked === 0 ? (
					<p className="text-[15px] text-muted-foreground">Nothing so far.</p>
				) : (
					<>
						<p className="flex items-baseline gap-2.5 rounded-md bg-warning-soft px-3 py-2.5 text-warning">
							<b className="text-lg">{blocked}</b>
							<span>connections in all</span>
						</p>
						<ul className="mt-2 flex flex-col gap-1 text-[15px]">
							{device.wouldBlock.map((w) => (
								<li key={`${w.site}-${w.mac}-${w.dst}-${w.port}`}>
									<b>{w.count}</b> to{" "}
									<span className="font-mono text-sm">
										{w.dst} {w.port}
									</span>
									{hostNames[w.dst] ? ` (${hostNames[w.dst]})` : ""}
									<span className="text-sm text-muted-foreground">
										{" "}
										in {siteLabel(w.site)}, last{" "}
										{formatWhen(w.lastAt, timeZone)}
									</span>
								</li>
							))}
						</ul>
						<p className="mt-2 text-sm text-muted-foreground">
							{sites.some(
								(s) =>
									s.mode === "log" &&
									device.wouldBlock.some((w) => w.site === s.id),
							)
								? "Counted, not blocked: a house in log mode lets them through. Give the device a role that reaches them, or let them be refused."
								: "Refused by its house. Give the device a role that reaches them if it needs them."}
						</p>
					</>
				)}
			</Section>

			<Section title="Reaches now" testId="reaches-now">
				<RoleReachList
					role={device.role ?? "guest"}
					hostNames={hostNames}
					showBasics
				/>
			</Section>

			<div className="mt-6 border-t pt-5">
				<Button
					variant="outline"
					size="sm"
					className="text-destructive max-md:min-h-11"
					disabled={remove.isPending}
					onClick={() => {
						if (
							window.confirm(
								"Delete this device? Its name and fixed addresses go at every house, and it becomes a guest.",
							)
						)
							remove.mutate();
					}}
				>
					Delete device
				</Button>
				<ErrorText error={remove.error} />
			</div>
		</section>
	);
}

/**
 * One MAC's last port check: each open port as a small label, a web port as
 * a link to its page with the page title (ports.show-admin).
 */
function PortCheck({
	check,
	showIp,
}: {
	check: PortCheckView;
	showIp: boolean;
}) {
	const timeZone = useTimeZone();
	return (
		<div className="mb-2 last:mb-0">
			<p className="text-sm text-muted-foreground">
				{showIp ? `${check.ip}, ` : ""}
				{check.open.length === 0 ? "none open, " : ""}checked{" "}
				{formatWhen(check.checkedAt, timeZone)}
			</p>
			{check.open.length > 0 ? (
				<ul className="mt-1.5 flex flex-col">
					{check.open.map((p) => (
						<li
							key={p.port}
							className="flex items-baseline justify-between gap-3 border-t py-2 first:border-t-0"
						>
							{p.scheme === null ? (
								<span className="font-mono text-sm">{p.port}</span>
							) : (
								<a
									href={portUrl(p.scheme, check.ip, p.port)}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex min-w-0 items-center gap-1.5 font-bold text-primary hover:underline"
									title={p.title ?? undefined}
								>
									<span className="truncate">
										{p.title ? `${p.port} ${p.title}` : p.port}
									</span>
									<Icon name="arrow" size={14} className="-rotate-45" />
								</a>
							)}
							<span className="shrink-0 font-mono text-xs text-muted-foreground">
								TCP {p.port}
								{p.scheme ? ` ${p.scheme}` : ""}
							</span>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/** Link a Headscale node by its numeric id; empty unlinks it (device.tailnet-link). */
function TailnetForm({
	deviceId,
	nodeId,
	label,
}: {
	deviceId: string;
	nodeId: number | null;
	label: string;
}) {
	const queryClient = useQueryClient();
	const [value, setValue] = useState(nodeId === null ? "" : String(nodeId));
	const save = useMutation({
		mutationFn: () => {
			const trimmed = value.trim();
			const parsed = trimmed === "" ? null : Number(trimmed);
			if (parsed !== null && !Number.isSafeInteger(parsed))
				throw new Error("a tailnet node id is a whole number");
			return setKnownDeviceTailnetNode({
				data: { deviceId, nodeId: parsed },
				headers: writeHeaders(),
			});
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<form
			className="flex flex-wrap items-center gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			<Input
				aria-label={label}
				className="min-h-9 w-32 font-mono text-sm max-md:min-h-11"
				inputMode="numeric"
				placeholder="node id"
				value={value}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button
				className="max-md:min-h-11"
				type="submit"
				size="sm"
				variant="outline"
				disabled={
					value.trim() === (nodeId === null ? "" : String(nodeId)) ||
					save.isPending
				}
			>
				Link
			</Button>
			<div className="w-full">
				<ErrorText error={save.error} />
			</div>
		</form>
	);
}

/** One MAC's fixed address at one managed house; empty removes it. */
function ReservationForm({
	mac,
	site,
	ip,
	showMac,
}: {
	mac: string;
	site: string;
	ip: string | null;
	showMac: boolean;
}) {
	const queryClient = useQueryClient();
	const [value, setValue] = useState(ip ?? "");
	const save = useMutation({
		mutationFn: () =>
			setKnownDeviceReservation({
				data: { mac, site, ip: value.trim() === "" ? null : value.trim() },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<form
			className="mt-2 flex flex-wrap items-center gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			<span
				className={cn(
					"w-24 text-sm text-muted-foreground",
					showMac && "w-full",
				)}
			>
				{siteLabel(site)}
				{showMac ? <span className="font-mono"> {mac}</span> : null}
			</span>
			<Input
				aria-label={`Address of ${mac} at ${site}`}
				className="min-h-9 w-40 font-mono text-sm max-md:min-h-11"
				placeholder="address"
				value={value}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button
				className="max-md:min-h-11"
				type="submit"
				size="sm"
				variant="outline"
				disabled={value.trim() === (ip ?? "") || save.isPending}
			>
				Save
			</Button>
			<div className="w-full">
				<ErrorText error={save.error} />
			</div>
		</form>
	);
}
