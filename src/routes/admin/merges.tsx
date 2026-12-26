import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { useState } from "react";

import { app } from "#/app.config";
import { AdminError } from "#/components/admin-nav";
import {
	deviceTitle,
	ErrorText,
	formatSeen,
	MergeForm,
	writeHeaders,
} from "#/components/registry";
import { Button } from "#/components/ui/button";
import { deviceKeys } from "#/lib/query-keys";
import type {
	KnownDeviceView,
	MergeSuggestionView,
	SuggestionDevice,
} from "#/lib/registry";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import {
	dismissSuggestion,
	listKnownDevices,
	listSuggestions,
} from "#/server/registry.functions";

/**
 * Merge suggestions with their evidence (merge.suggest), each confirmed or
 * dismissed by a person (merge.never-automatic), and a manual merge of any
 * two devices. The admin picks the surviving name, owner and role
 * (merge.choose-survivor). Admins only.
 */
export const Route = createFileRoute("/admin/merges")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({
			data: { returnTo: "/admin/merges" },
		});
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		await getAdminOverview();
		await Promise.all([
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.suggestions,
				queryFn: () => listSuggestions(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.known,
				queryFn: () => listKnownDevices(),
			}),
		]);
		return { status };
	},
	component: MergesPage,
	errorComponent: ({ error }) => <AdminError title="Merges" error={error} />,
});

function MergesPage() {
	const { status } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({ queryClient, enabled: status.realtime });
	const poll = status.realtime ? false : app.pollMs;
	const suggestions = useQuery({
		queryKey: deviceKeys.suggestions,
		queryFn: () => listSuggestions(),
		refetchInterval: poll,
	});
	const devices = useQuery({
		queryKey: deviceKeys.known,
		queryFn: () => listKnownDevices(),
		refetchInterval: poll,
	});
	return (
		<main className="mx-auto flex max-w-5xl flex-col gap-4 p-4 sm:p-6">
			<h1 className="text-2xl font-semibold">Merges</h1>
			<p className="text-sm text-muted-foreground">
				A new MAC often belongs to a device the registry already knows. Nothing
				merges until someone confirms it; a merge keeps every MAC and sighting
				of both devices.
			</p>
			<h2 className="text-lg font-medium">Suggestions</h2>
			{suggestions.data && suggestions.data.length > 0 ? (
				<ul className="flex flex-col gap-3" data-testid="suggestions">
					{suggestions.data.map((s) => (
						<Suggestion key={`${s.device.id}-${s.target.id}`} suggestion={s} />
					))}
				</ul>
			) : (
				<p className="text-muted-foreground" data-testid="no-suggestions">
					No open suggestions.
				</p>
			)}
			<h2 className="text-lg font-medium">Merge any two devices</h2>
			<ManualMerge devices={devices.data ?? []} />
		</main>
	);
}

function Suggestion({ suggestion: s }: { suggestion: MergeSuggestionView }) {
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: () =>
			dismissSuggestion({
				data: { deviceId: s.device.id, targetId: s.target.id },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<li
			className="flex flex-col gap-2 rounded-md border p-3"
			data-testid="suggestion"
		>
			<p className="text-sm">
				<span className="font-medium">{deviceTitle(s.device)}</span> (
				{s.device.macs.join(", ")}, seen {s.device.lastSite ?? "nowhere"}{" "}
				{formatSeen(s.device.lastSeenAt)}) is probably{" "}
				<span className="font-medium">{deviceTitle(s.target)}</span>.
			</p>
			<ul className="list-disc pl-5 text-xs" data-testid="evidence">
				{s.evidence.map((e) => (
					<li key={e}>{e}</li>
				))}
			</ul>
			<MergeForm source={s.device} target={s.target} admin />
			<div>
				<Button
					size="sm"
					variant="outline"
					disabled={dismiss.isPending}
					onClick={() => dismiss.mutate()}
				>
					Not the same device
				</Button>
			</div>
			<ErrorText error={dismiss.error} />
		</li>
	);
}

function asSuggestionDevice(d: KnownDeviceView): SuggestionDevice {
	return {
		id: d.id,
		name: d.name,
		owner: d.owner,
		role: d.role,
		lastSite: d.lastSite,
		lastSeenAt: d.lastSeenAt,
		macs: d.macs.map((m) => m.mac),
	};
}

function optionLabel(d: KnownDeviceView): string {
	return `${deviceTitle(d)} (${d.macs.map((m) => m.mac).join(", ")})`;
}

function ManualMerge({ devices }: { devices: KnownDeviceView[] }) {
	const [sourceId, setSourceId] = useState("");
	const [targetId, setTargetId] = useState("");
	const source = devices.find((d) => d.id === sourceId);
	const target = devices.find((d) => d.id === targetId);
	const select = (
		label: string,
		value: string,
		onChange: (v: string) => void,
	) => (
		<select
			aria-label={label}
			className="h-8 max-w-full rounded-md border bg-background px-2 text-sm"
			value={value}
			onChange={(event) => onChange(event.target.value)}
		>
			<option value="">choose a device</option>
			{devices.map((d) => (
				<option key={d.id} value={d.id}>
					{optionLabel(d)}
				</option>
			))}
		</select>
	);
	return (
		<div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
			<div className="flex flex-wrap items-center gap-2">
				Merge {select("Device to merge away", sourceId, setSourceId)} into{" "}
				{select("Device to keep", targetId, setTargetId)}
			</div>
			{source && target && source.id !== target.id ? (
				<MergeForm
					key={`${source.id}-${target.id}`}
					source={asSuggestionDevice(source)}
					target={asSuggestionDevice(target)}
					admin
					onDone={() => {
						setSourceId("");
						setTargetId("");
					}}
				/>
			) : null}
		</div>
	);
}
