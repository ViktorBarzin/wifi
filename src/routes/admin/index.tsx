import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { useState } from "react";

import { app } from "#/app.config";
import { AdminError } from "#/components/admin-nav";
import {
	ErrorText,
	formatSeen,
	RenameForm,
	RoleSelect,
	writeHeaders,
} from "#/components/registry";
import { RoleMap } from "#/components/role-map";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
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
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import {
	deleteKnownDevice,
	getTailnetStatus,
	listKnownDevices,
	listPeople,
	listSites,
	setKnownDeviceOwner,
	setKnownDeviceReservation,
	setKnownDeviceRole,
	setKnownDeviceTailnetNode,
} from "#/server/registry.functions";

/**
 * Every Known device: its MACs, where it was last seen, its sightings, open
 * ports, reservations (pending ones too) and would-block counts, with every field
 * editable (edit.admin-all). Admins only: the admin check runs inside
 * getAdminOverview and every registry function; a non-admin sees the
 * "admins only" error.
 */
export const Route = createFileRoute("/admin/")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({ data: { returnTo: "/admin" } });
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		const overview = await getAdminOverview();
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
		]);
		return { status, overview };
	},
	component: DevicesPage,
	errorComponent: ({ error }) => <AdminError title="Admin" error={error} />,
});

function DevicesPage() {
	const { status, overview } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({ queryClient, enabled: status.realtime });
	const poll = status.realtime ? false : app.pollMs;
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
	// Polled even with realtime on: the push loop writes no registry event.
	const tailnet = useQuery({
		queryKey: deviceKeys.tailnet,
		queryFn: () => getTailnetStatus(),
		refetchInterval: app.pollMs,
	});
	const managed = (sites.data ?? []).filter((s) => s.manage === "manage");

	return (
		<main
			className="mx-auto flex max-w-5xl flex-col gap-4 p-4 sm:p-6"
			data-testid="admin-home"
		>
			<h1 className="text-2xl font-semibold">All devices</h1>
			<p className="text-sm text-muted-foreground">
				Signed in to {app.displayName} as {overview.username}. One row per Known
				device, whatever site it is at. A device with no role is a guest at
				every site. A name becomes name.viktorbarzin.lan at the site the device
				was seen at last.
			</p>
			{tailnet.data ? <TailnetPushFailing status={tailnet.data} /> : null}
			{devices.isPending ? (
				<p className="text-muted-foreground">Loading...</p>
			) : devices.isError ? (
				<p role="alert">Could not load the devices.</p>
			) : (
				<div data-testid="devices" className="overflow-x-auto">
					<table className="w-full text-left text-sm">
						<thead className="text-muted-foreground">
							<tr>
								<th className="p-2 font-medium">Device</th>
								<th className="p-2 font-medium">Seen</th>
								<th className="p-2 font-medium">Ports</th>
								<th className="p-2 font-medium">Reservations</th>
								<th className="p-2 font-medium">Would block</th>
								<th className="p-2 font-medium">Edit</th>
							</tr>
						</thead>
						<tbody>
							{devices.data.map((device) => (
								<DeviceRow
									key={device.id}
									device={device}
									people={people.data ?? []}
									managed={managed}
								/>
							))}
						</tbody>
					</table>
				</div>
			)}
			<RoleMap />
			{status.cloud ? null : (
				<a className="underline" href="/admin/requests">
					Access requests ({overview.pendingRequests ?? 0})
				</a>
			)}
		</main>
	);
}

/**
 * Shown while the tailnet push's last pass failed (role.tailnet). Headscale
 * checks the whole policy, so one refused role grant holds back every role
 * and link change until the role, the link or the base policy changes.
 */
function TailnetPushFailing({ status }: { status: TailnetStatusView }) {
	if (status.lastError === null) return null;
	return (
		<p
			role="alert"
			className="text-sm text-destructive"
			data-testid="tailnet-push-failing"
		>
			The tailnet push failed at {formatSeen(status.lastErrorAt)}:{" "}
			{status.lastError}. The tailnet keeps{" "}
			{status.lastInSyncAt === null
				? "the policy it had before the registry's first push"
				: `the policy from ${formatSeen(status.lastInSyncAt)}`}
			, so no role or link change reaches it until this clears.
		</p>
	);
}

function DeviceRow({
	device,
	people,
	managed,
}: {
	device: KnownDeviceView;
	people: PersonView[];
	managed: SiteView[];
}) {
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
		onSettled: refresh,
	});
	const blocked = device.wouldBlock.reduce((n, w) => n + w.count, 0);
	return (
		<tr
			className="border-t align-top"
			data-testid="device-row"
			data-device-id={device.id}
			data-mac={key}
		>
			<td className="p-2">
				<div className="font-medium break-words" data-testid="device-title">
					{device.name ?? device.sightings[0]?.hostname ?? "Unnamed device"}
					{device.name === null ? (
						<span className="text-xs text-muted-foreground"> (unnamed)</span>
					) : null}
				</div>
				<ul className="font-mono text-xs">
					{device.macs.map((m) => (
						<li key={m.mac}>
							{m.mac}
							{m.extender ? (
								<span className="text-muted-foreground">
									{" "}
									(made by {m.extender})
								</span>
							) : null}
						</li>
					))}
				</ul>
				<div className="text-xs text-muted-foreground">
					{device.owner ? `${device.owner.name}'s, ` : ""}
					{device.role ?? "guest"}
					{device.tailnetNodeId !== null
						? `, tailnet node ${device.tailnetNodeId}`
						: ""}
					{device.tailnetMissing ? (
						<span className="text-destructive"> (not in Headscale)</span>
					) : null}
				</div>
			</td>
			<td className="p-2 text-xs">
				<div data-testid="last-seen">
					{device.lastSite ?? "never seen"}, {formatSeen(device.lastSeenAt)}
				</div>
				<ul className="text-muted-foreground">
					{device.sightings.map((s) => (
						<li key={`${s.mac}-${s.site}`}>
							{s.site} {s.ip}
							{s.hostname ? ` "${s.hostname}"` : ""}, {formatSeen(s.lastSeenAt)}
						</li>
					))}
				</ul>
			</td>
			<td className="p-2 text-xs" data-testid="ports">
				{device.ports.length === 0 ? (
					<span className="text-muted-foreground">not checked</span>
				) : (
					device.ports.map((check) => (
						<PortCheck
							key={check.mac}
							check={check}
							showIp={device.ports.length > 1}
						/>
					))
				)}
			</td>
			<td className="p-2 text-xs" data-testid="reservations">
				<ul>
					{device.reservations.map((r) => (
						<li key={`${r.mac}-${r.site}`}>
							{r.site} {r.ip ?? "pending"}
							<span className="text-muted-foreground">
								{" "}
								({r.mac}, {r.source})
							</span>
						</li>
					))}
				</ul>
				{device.macs.flatMap((m) =>
					managed.map((site) => (
						<ReservationForm
							key={`${m.mac}-${site.id}-${
								device.reservations.find(
									(r) => r.mac === m.mac && r.site === site.id,
								)?.ip ?? ""
							}`}
							mac={m.mac}
							site={site.id}
							ip={
								device.reservations.find(
									(r) => r.mac === m.mac && r.site === site.id,
								)?.ip ?? null
							}
						/>
					)),
				)}
			</td>
			<td className="p-2 text-xs" data-testid="would-block">
				{blocked === 0 ? (
					<span className="text-muted-foreground">none</span>
				) : (
					<>
						<div className="font-medium">{blocked} connections</div>
						<ul className="text-muted-foreground">
							{device.wouldBlock.map((w) => (
								<li key={`${w.site}-${w.mac}-${w.dst}-${w.port}`}>
									{w.site}: {w.dst} {w.port} x{w.count}
								</li>
							))}
						</ul>
					</>
				)}
			</td>
			<td className="flex min-w-72 flex-col gap-2 p-2">
				<RenameForm
					key={device.name ?? ""}
					deviceId={device.id}
					name={device.name}
					label={`Name of ${key}`}
				/>
				<div className="flex flex-wrap items-center gap-2">
					<RoleSelect
						label={`Role of ${key}`}
						value={device.role}
						disabled={role.isPending}
						onChange={(value) => role.mutate(value)}
					/>
					<select
						aria-label={`Owner of ${key}`}
						className="h-8 rounded-md border bg-background px-2 text-sm"
						value={device.owner?.id ?? ""}
						disabled={owner.isPending}
						onChange={(event) =>
							owner.mutate(
								event.target.value === "" ? null : event.target.value,
							)
						}
					>
						<option value="">no owner</option>
						{people.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
				</div>
				<TailnetForm
					key={device.tailnetNodeId ?? "none"}
					deviceId={device.id}
					nodeId={device.tailnetNodeId}
					label={`Tailnet node of ${key}`}
				/>
				<div>
					<Button
						size="xs"
						variant="ghost"
						disabled={remove.isPending}
						onClick={() => {
							if (
								window.confirm(
									"Delete this device? Its name and reservations go at every site, and it becomes a guest.",
								)
							)
								remove.mutate();
						}}
					>
						Delete
					</Button>
				</div>
				<ErrorText error={role.error ?? owner.error ?? remove.error} />
			</td>
		</tr>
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
	return (
		<div className="mb-1">
			<div className="text-muted-foreground">
				{showIp ? `${check.ip}, ` : ""}
				{check.open.length === 0 ? "none open, " : ""}checked{" "}
				{formatSeen(check.checkedAt)}
			</div>
			{check.open.length > 0 ? (
				<ul className="mt-1 flex flex-wrap gap-1">
					{check.open.map((p) => (
						<li key={p.port} className="rounded border px-1 font-mono text-xs">
							{p.scheme === null ? (
								<span>{p.port}</span>
							) : (
								<a
									href={portUrl(p.scheme, check.ip, p.port)}
									target="_blank"
									rel="noopener noreferrer"
									className="block max-w-48 truncate underline"
									title={p.title ?? undefined}
								>
									{p.title ? `${p.port} ${p.title}` : p.port}
								</a>
							)}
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
				className="h-8 w-28 font-mono text-xs"
				inputMode="numeric"
				placeholder="tailnet node"
				value={value}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button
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

/** One MAC's fixed address at one managed site; empty removes it. */
function ReservationForm({
	mac,
	site,
	ip,
}: {
	mac: string;
	site: string;
	ip: string | null;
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
			className="mt-1 flex flex-wrap items-center gap-1"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			<Input
				aria-label={`Address of ${mac} at ${site}`}
				className="h-7 w-32 font-mono text-xs"
				placeholder={`${site} address`}
				value={value}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button
				type="submit"
				size="xs"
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
