import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";

import { app } from "#/app.config";
import {
	describeDevice,
	deviceTitle,
	ErrorText,
	formatSeen,
	MergeForm,
	RenameForm,
	writeHeaders,
} from "#/components/registry";
import { RoleMap } from "#/components/role-map";
import { Button } from "#/components/ui/button";
import { deviceKeys } from "#/lib/query-keys";
import type { MergeSuggestionView, ThisDeviceView } from "#/lib/registry";
import { type Role, roleOf } from "#/lib/roles";
import { getAccessStatus, type PageAccess } from "#/server/access.functions";
import {
	claimThisDevice,
	dismissSuggestion,
	setOwnRole,
	thisDevice,
} from "#/server/registry.functions";

/**
 * "This device": the Known device the request comes from (by its address on
 * the main LAN of any site), its name, site, role and owner. Anyone sees it.
 * A signed-in member may claim it, give it their own role or make it a guest
 * (edit.claim-unowned, edit.own-role-self-service), rename the devices they
 * own and confirm merges between them (edit.owner-names-merges).
 */
export const Route = createFileRoute("/")({
	loader: async ({ context }) => {
		const [status] = await Promise.all([
			getAccessStatus({ data: { returnTo: "/" } }),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.thisDevice,
				queryFn: () => thisDevice(),
			}),
		]);
		return { status };
	},
	component: Home,
});

function Home() {
	const { status } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({
		queryClient,
		enabled: status.realtime && status.signedIn,
	});
	const page = useQuery({
		queryKey: deviceKeys.thisDevice,
		queryFn: () => thisDevice(),
		refetchInterval: status.realtime && status.signedIn ? false : app.pollMs,
	});
	const data = page.data;
	const here = data?.here ?? null;
	return (
		<main className="mx-auto flex min-h-dvh max-w-md flex-col gap-5 p-6">
			<header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				<h1 className="text-2xl font-semibold">{app.displayName}</h1>
				{status.signedIn ? (
					<span className="flex min-w-0 items-baseline gap-3 text-sm text-muted-foreground">
						<span className="break-all" data-testid="username">
							{status.username}
						</span>
						{status.signOutUrl ? (
							<a className="underline" href={status.signOutUrl}>
								Sign out
							</a>
						) : null}
					</span>
				) : null}
			</header>
			<h2 className="text-lg font-medium">This device</h2>
			{here ? (
				<ThisDeviceCard here={here} />
			) : (
				<p data-testid="device-unknown">
					This device is not on the home Wi-Fi of any site
					{data?.ip ? ` (its address is ${data.ip})` : ""}. Open this page on a
					device connected to the home Wi-Fi in London or Sofia.
				</p>
			)}
			{!status.signedIn ? (
				<a className="underline" href={status.signInUrl}>
					Sign in to use your role on this device
				</a>
			) : here ? (
				<OwnDeviceActions
					status={status}
					here={here}
					personId={data?.personId ?? null}
				/>
			) : null}
			{status.signedIn && !status.member ? (
				<p className="text-sm text-muted-foreground">
					Your account has no Wi-Fi role.{" "}
					<a className="underline" href="/pending">
						Ask for access
					</a>
				</p>
			) : null}
			{data && data.suggestions.length > 0 ? (
				<Suggestions
					suggestions={data.suggestions}
					personId={data.personId}
					admin={status.admin}
				/>
			) : null}
			{data && data.mine.length > 0 ? (
				<section className="flex flex-col gap-3" data-testid="my-devices">
					<h2 className="text-lg font-medium">Your devices</h2>
					<ul className="flex flex-col gap-3">
						{data.mine.map((device) => (
							<li
								key={device.id}
								className="flex flex-col gap-1 rounded-md border p-3"
								data-testid="my-device"
								data-device-id={device.id}
							>
								<div className="font-medium break-all">
									{deviceTitle(device)}
									{device.id === here?.device.id ? " (this device)" : ""}
								</div>
								<div className="text-xs text-muted-foreground">
									{device.role ?? "guest"}, last seen{" "}
									{device.lastSite ?? "nowhere"},{" "}
									{formatSeen(device.lastSeenAt)}
								</div>
								<div className="font-mono text-xs">
									{device.macs.map((m) => m.mac).join(", ")}
								</div>
								<RenameForm
									key={device.name ?? ""}
									deviceId={device.id}
									name={device.name}
									label={`Name of ${device.macs[0]?.mac ?? device.id}`}
								/>
							</li>
						))}
					</ul>
				</section>
			) : null}
			<RoleMap current={here ? here.device.role : undefined} />
			{status.admin ? (
				<a className="text-sm underline" href="/admin">
					All devices
				</a>
			) : null}
		</main>
	);
}

function ThisDeviceCard({ here }: { here: ThisDeviceView }) {
	const device = here.device;
	const seen = device.sightings.find(
		(s) => s.mac === here.mac && s.site === here.site,
	);
	const calls =
		seen?.hostname && seen.hostname !== device.name ? seen.hostname : null;
	return (
		<dl
			className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md border p-4"
			data-testid="this-device"
		>
			<dt className="text-muted-foreground">Name</dt>
			<dd className="break-all" data-testid="device-name">
				{deviceTitle(device)}
				{calls ? ` (calls itself ${calls})` : ""}
			</dd>
			<dt className="text-muted-foreground">Site</dt>
			<dd data-testid="device-site">{here.site}</dd>
			<dt className="text-muted-foreground">MAC</dt>
			<dd className="font-mono">{here.mac}</dd>
			<dt className="text-muted-foreground">Role</dt>
			<dd data-testid="device-role">{device.role ?? "guest"}</dd>
			<dt className="text-muted-foreground">Owner</dt>
			<dd data-testid="device-owner">{device.owner?.name ?? "nobody"}</dd>
		</dl>
	);
}

function OwnDeviceActions({
	status,
	here,
	personId,
}: {
	status: PageAccess;
	here: ThisDeviceView;
	personId: string | null;
}) {
	const queryClient = useQueryClient();
	const mine = roleOf(status);
	const current = here.device.role;
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: deviceKeys.all });
	const set = useMutation({
		mutationFn: (role: Role | null) =>
			setOwnRole({ data: { role }, headers: writeHeaders() }),
		onSettled: refresh,
	});
	const claim = useMutation({
		mutationFn: () => claimThisDevice({ headers: writeHeaders() }),
		onSettled: refresh,
	});
	if (mine === null) return null;
	const owner = here.device.owner;
	const claimable = owner === null && (current === null || current === mine);
	return (
		<div className="flex flex-col gap-2">
			{claimable ? (
				<Button
					variant="secondary"
					disabled={claim.isPending}
					onClick={() => claim.mutate()}
				>
					Claim this device as mine
				</Button>
			) : owner !== null && owner.id === personId ? (
				<p className="text-sm text-muted-foreground">This device is yours.</p>
			) : null}
			<Button
				disabled={set.isPending || current === mine}
				onClick={() => set.mutate(mine)}
			>
				Give this device my role ({mine})
			</Button>
			<Button
				variant="outline"
				disabled={set.isPending || current === null}
				onClick={() => set.mutate(null)}
			>
				Make this device a guest
			</Button>
			{set.isError ? (
				<p role="alert" className="text-sm text-destructive">
					Could not change the role: {set.error.message}
				</p>
			) : null}
			<ErrorText error={claim.error} />
		</div>
	);
}

/** Merge suggestions about the person's devices; they may confirm one when they own both. */
function Suggestions({
	suggestions,
	personId,
	admin,
}: {
	suggestions: MergeSuggestionView[];
	personId: string | null;
	admin: boolean;
}) {
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: (s: MergeSuggestionView) =>
			dismissSuggestion({
				data: { deviceId: s.device.id, targetId: s.target.id },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<section className="flex flex-col gap-3" data-testid="suggestions">
			<h2 className="text-lg font-medium">Possible duplicates</h2>
			{suggestions.map((s) => {
				const ownsBoth =
					personId !== null &&
					s.device.owner?.id === personId &&
					s.target.owner?.id === personId;
				return (
					<div
						key={`${s.device.id}-${s.target.id}`}
						className="flex flex-col gap-2 rounded-md border p-3"
						data-testid="suggestion"
					>
						<p className="text-sm">
							{describeDevice(s.device)} is probably {describeDevice(s.target)}:{" "}
							{s.evidence.join("; ")}
						</p>
						{ownsBoth || admin ? (
							<MergeForm source={s.device} target={s.target} admin={admin} />
						) : (
							<p className="text-xs text-muted-foreground">
								Claim both devices to merge them yourself, or ask an admin.
							</p>
						)}
						<div>
							<Button
								size="sm"
								variant="outline"
								disabled={dismiss.isPending}
								onClick={() => dismiss.mutate(s)}
							>
								Not the same device
							</Button>
						</div>
					</div>
				);
			})}
			<ErrorText error={dismiss.error} />
		</section>
	);
}
