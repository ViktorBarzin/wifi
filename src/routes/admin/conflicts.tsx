import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { useState } from "react";

import { app } from "#/app.config";
import { AdminError } from "#/components/admin-nav";
import { ErrorText, formatSeen, writeHeaders } from "#/components/registry";
import { Button } from "#/components/ui/button";
import { deviceKeys } from "#/lib/query-keys";
import type { ConflictKind, ConflictView } from "#/lib/registry";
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
		return { status };
	},
	component: ConflictsPage,
	errorComponent: ({ error }) => <AdminError title="Conflicts" error={error} />,
});

const KIND_TEXT: Record<ConflictKind, string> = {
	overwritten: "The registry overwrote a router edit",
	refused: "A router edit clashed with another device and was not applied",
	mass_delete: "The router dropped many reservations at once; nothing deleted",
	dhcp_test_failed: "The router rolled back a change that broke its DHCP test",
};

function ConflictsPage() {
	const { status } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({ queryClient, enabled: status.realtime });
	const [includeDismissed, setIncludeDismissed] = useState(false);
	const conflicts = useQuery({
		queryKey: deviceKeys.conflicts(includeDismissed),
		queryFn: () => listConflicts({ data: { includeDismissed } }),
		refetchInterval: status.realtime ? false : app.pollMs,
	});
	return (
		<main className="mx-auto flex max-w-5xl flex-col gap-4 p-4 sm:p-6">
			<h1 className="text-2xl font-semibold">Conflicts</h1>
			<label className="flex items-center gap-2 text-sm">
				<input
					type="checkbox"
					checked={includeDismissed}
					onChange={(event) => setIncludeDismissed(event.target.checked)}
				/>
				Show dismissed
			</label>
			{conflicts.data && conflicts.data.length > 0 ? (
				<ul className="flex flex-col gap-3" data-testid="conflicts">
					{conflicts.data.map((c) => (
						<Conflict key={c.id} conflict={c} />
					))}
				</ul>
			) : (
				<p className="text-muted-foreground" data-testid="no-conflicts">
					No conflicts.
				</p>
			)}
		</main>
	);
}

function Conflict({ conflict: c }: { conflict: ConflictView }) {
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: () =>
			dismissConflict({ data: { id: c.id }, headers: writeHeaders() }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<li
			className="flex flex-col gap-1 rounded-md border p-3 text-sm"
			data-testid="conflict"
			data-kind={c.kind}
		>
			<div>
				<span className="font-medium">{c.site}</span>: {KIND_TEXT[c.kind]}
				{c.deviceName ? `, ${c.deviceName}` : ""}
			</div>
			<div className="text-xs text-muted-foreground">
				{formatSeen(c.at)}
				{c.dismissedAt ? `, dismissed ${formatSeen(c.dismissedAt)}` : ""}
			</div>
			<dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono text-xs">
				<dt className="text-muted-foreground">router</dt>
				<dd className="break-all">{c.routerValue ?? "-"}</dd>
				<dt className="text-muted-foreground">registry</dt>
				<dd className="break-all">{c.registryValue ?? "-"}</dd>
			</dl>
			{c.dismissedAt === null ? (
				<div>
					<Button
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
		</li>
	);
}
