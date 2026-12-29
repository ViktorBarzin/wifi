import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardTitle,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useState } from "react";
import { app } from "#/app.config";
import { Icon } from "#/components/icon";
import { NativeSelect } from "#/components/native-select";
import { PageError } from "#/components/page-error";
import {
	deviceTitle,
	ErrorText,
	MergeForm,
	writeHeaders,
} from "#/components/registry";
import { RoleBadge } from "#/components/role-badge";
import { siteLabel } from "#/lib/access";
import { deviceKeys } from "#/lib/query-keys";
import type {
	KnownDeviceView,
	MergeSuggestionView,
	SuggestionDevice,
} from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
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
		return { realtime: status.realtime };
	},
	component: MergesPage,
	errorComponent: ({ error }) => <PageError title="Merges" error={error} />,
});

function MergesPage() {
	const { realtime } = Route.useLoaderData();
	const poll = realtime ? false : app.pollMs;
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
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Merges"
				description="A new MAC often belongs to a device the registry knows already. Nothing merges until someone confirms it, and a merge keeps every MAC and sighting of both devices. You pick the name, owner and role that stay."
			/>
			<h2 className="mb-3 text-2xl font-bold">Suggestions</h2>
			{suggestions.data && suggestions.data.length > 0 ? (
				<ul className="mb-8 flex flex-col gap-4" data-testid="suggestions">
					{suggestions.data.map((s) => (
						<Suggestion key={`${s.device.id}-${s.target.id}`} suggestion={s} />
					))}
				</ul>
			) : (
				<div className="mb-8" data-testid="no-suggestions">
					<EmptyState
						title="No open suggestions"
						text={
							<>
								When a new MAC looks like a device the registry knows, it shows
								here with the evidence.
							</>
						}
					/>
				</div>
			)}
			<ManualMerge devices={devices.data ?? []} />
		</>
	);
}

/** One end of a suggestion: name, owner, role, MACs and where it was seen. */
function MergeEnd({
	label,
	device,
}: {
	label: string;
	device: SuggestionDevice;
}) {
	const timeZone = useTimeZone();
	return (
		<div className="min-w-0 rounded-lg bg-muted p-3.5">
			<p className="text-sm text-muted-foreground">{label}</p>
			<div className="mt-1 flex flex-wrap items-center justify-between gap-2">
				<b className="[overflow-wrap:anywhere]">{deviceTitle(device)}</b>
				<RoleBadge role={device.role} />
			</div>
			<p className="mt-1 text-sm text-muted-foreground">
				{device.owner ? `${device.owner.name}'s` : "No owner"}, seen{" "}
				{device.lastSite ? `in ${siteLabel(device.lastSite)}` : "nowhere"}{" "}
				{device.lastSeenAt ? formatWhen(device.lastSeenAt, timeZone) : ""}
			</p>
			<p className="mt-1 font-mono text-sm [overflow-wrap:anywhere]">
				{device.macs.join(", ")}
			</p>
		</div>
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
		<li data-testid="suggestion" className="min-w-0">
			<Card>
				<CardContent>
					<p className="text-[17px]">
						<b>{deviceTitle(s.device)}</b> is probably{" "}
						<b>{deviceTitle(s.target)}</b>.
					</p>
					<div className="mt-3 grid items-center gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
						<MergeEnd label="Merge away" device={s.device} />
						<Icon
							name="arrow"
							className="justify-self-center text-muted-foreground max-md:rotate-90"
						/>
						<MergeEnd label="Into" device={s.target} />
					</div>
					<h3 className="mt-4 text-sm font-bold text-muted-foreground">
						Why we think so
					</h3>
					<ul
						className="mt-1 flex flex-col gap-1 text-[15px]"
						data-testid="evidence"
					>
						{s.evidence.map((e) => (
							<li key={e} className="flex items-start gap-2">
								<Icon name="check" size={18} className="mt-0.5 text-success" />
								{e}
							</li>
						))}
					</ul>
					<div className="mt-4 border-t pt-4">
						<MergeForm source={s.device} target={s.target} admin />
					</div>
					<div className="mt-3">
						<Button
							className="max-md:min-h-11"
							size="sm"
							variant="ghost"
							disabled={dismiss.isPending}
							onClick={() => dismiss.mutate()}
						>
							Not the same device
						</Button>
					</div>
					<ErrorText error={dismiss.error} />
				</CardContent>
			</Card>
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
		id: string,
		label: string,
		text: string,
		value: string,
		onChange: (v: string) => void,
	) => (
		<label
			htmlFor={id}
			className="flex min-w-0 flex-col gap-1.5 text-[15px] font-bold"
		>
			{text}
			<NativeSelect
				id={id}
				aria-label={label}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			>
				<option value="">Choose a device</option>
				{devices.map((d) => (
					<option key={d.id} value={d.id}>
						{optionLabel(d)}
					</option>
				))}
			</NativeSelect>
		</label>
	);
	return (
		<Card>
			<CardContent className="flex flex-col gap-4">
				<div>
					<CardTitle role="heading" aria-level={2}>
						Merge any two devices
					</CardTitle>
					<CardDescription>
						For two devices the registry did not link, such as a phone that
						changed its private address.
					</CardDescription>
				</div>
				<div className="grid gap-3 md:grid-cols-2">
					{select(
						"merge-source",
						"Device to merge away",
						"Merge away",
						sourceId,
						setSourceId,
					)}
					{select(
						"merge-target",
						"Device to keep",
						"Into",
						targetId,
						setTargetId,
					)}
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
			</CardContent>
		</Card>
	);
}
