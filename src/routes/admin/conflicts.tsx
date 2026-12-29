import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Button, Card, CardContent } from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useState } from "react";
import { app } from "#/app.config";
import { PageError } from "#/components/page-error";
import { ErrorText, writeHeaders } from "#/components/registry";
import { StatusBadge } from "#/components/status-badge";
import { siteLabel } from "#/lib/access";
import { deviceKeys } from "#/lib/query-keys";
import type { ConflictKind, ConflictView } from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import { dismissConflict, listConflicts } from "#/server/registry.functions";

/**
 * Router edits the registry overwrote or refused, reports that dropped many
 * reservations, and rolled-back reservation changes, each with both versions
 * (sync.registry-wins-ties, sync.reject-clash, sync.no-mass-delete,
 * sync.never-breaks-dhcp). Admins only.
 */
export const Route = createFileRoute("/admin/conflicts")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({
			data: { returnTo: "/admin/conflicts" },
		});
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		await getAdminOverview();
		await context.queryClient.ensureQueryData({
			queryKey: deviceKeys.conflicts(false),
			queryFn: () => listConflicts({ data: { includeDismissed: false } }),
		});
		return { realtime: status.realtime };
	},
	component: ConflictsPage,
	errorComponent: ({ error }) => <PageError title="Conflicts" error={error} />,
});

const KIND_TEXT: Record<ConflictKind, string> = {
	overwritten: "The registry overwrote a router edit",
	refused: "A router edit clashed with another device and was not applied",
	mass_delete:
		"The router dropped many fixed addresses at once; nothing was deleted",
	dhcp_test_failed: "The router rolled back a change that broke its DHCP test",
};

function ConflictsPage() {
	const { realtime } = Route.useLoaderData();
	const [includeDismissed, setIncludeDismissed] = useState(false);
	const conflicts = useQuery({
		queryKey: deviceKeys.conflicts(includeDismissed),
		queryFn: () => listConflicts({ data: { includeDismissed } }),
		refetchInterval: realtime ? false : app.pollMs,
	});
	return (
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Conflicts"
				description="When a house's router and the registry disagree, the registry wins and keeps both versions here: router edits it overwrote or refused, reports that dropped many fixed addresses at once, and changes a router rolled back. Dismiss one once you have looked at it."
				actions={
					<label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[10px] border border-input bg-card px-3.5 font-semibold">
						<input
							type="checkbox"
							className="size-[18px] accent-primary"
							checked={includeDismissed}
							onChange={(event) => setIncludeDismissed(event.target.checked)}
						/>
						Show dismissed
					</label>
				}
			/>
			{conflicts.data && conflicts.data.length > 0 ? (
				<ul className="flex flex-col gap-4" data-testid="conflicts">
					{conflicts.data.map((c) => (
						<Conflict key={c.id} conflict={c} />
					))}
				</ul>
			) : (
				<div data-testid="no-conflicts">
					<EmptyState
						title="No conflicts"
						text={<>Every router agrees with the registry.</>}
					/>
				</div>
			)}
		</>
	);
}

function Conflict({ conflict: c }: { conflict: ConflictView }) {
	const timeZone = useTimeZone();
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: () =>
			dismissConflict({ data: { id: c.id }, headers: writeHeaders() }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<li data-testid="conflict" data-kind={c.kind} className="min-w-0">
			<Card>
				<CardContent>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="min-w-0">
							<p className="text-[17px] font-bold">{KIND_TEXT[c.kind]}</p>
							<p className="text-sm text-muted-foreground">
								{siteLabel(c.site)}
								{c.deviceName ? `, ${c.deviceName}` : ""},{" "}
								{formatWhen(c.at, timeZone)}
							</p>
						</div>
						{c.dismissedAt ? (
							<StatusBadge tone="muted" className="text-xs">
								dismissed {formatWhen(c.dismissedAt, timeZone)}
							</StatusBadge>
						) : null}
					</div>
					<dl className="mt-3 grid gap-3 md:grid-cols-2">
						<div className="min-w-0 rounded-lg bg-muted p-3">
							<dt className="text-sm text-muted-foreground">The router had</dt>
							<dd className="mt-1 font-mono text-sm break-all">
								{c.routerValue ?? "-"}
							</dd>
						</div>
						<div className="min-w-0 rounded-lg bg-success-soft/60 p-3">
							<dt className="text-sm text-muted-foreground">
								The registry kept
							</dt>
							<dd className="mt-1 font-mono text-sm break-all">
								{c.registryValue ?? "-"}
							</dd>
						</div>
					</dl>
					{c.dismissedAt === null ? (
						<div className="mt-3">
							<Button
								className="max-md:min-h-11"
								size="sm"
								variant="outline"
								disabled={dismiss.isPending}
								onClick={() => dismiss.mutate()}
							>
								Dismiss
							</Button>
						</div>
					) : null}
					<ErrorText error={dismiss.error} />
				</CardContent>
			</Card>
		</li>
	);
}
