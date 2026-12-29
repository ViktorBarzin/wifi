import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import type { PendingRequestView } from "@viktorbarzin/auth";
import {
	Button,
	buttonVariants,
	Card,
	CardContent,
	CardDescription,
	CardTitle,
	cn,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useState } from "react";
import { app } from "#/app.config";
import { Icon } from "#/components/icon";
import { PageError } from "#/components/page-error";
import { ErrorText, writeHeaders } from "#/components/registry";
import { deviceKeys } from "#/lib/query-keys";
import type { AdminRequestCard } from "#/lib/registry";
import { formatWhen, useTimeZone } from "#/lib/time-zone";
import {
	approveAccessRequest,
	getAccessStatus,
	getAdminOverview,
} from "#/server/access.functions";
import { getAccessMap } from "#/server/access-map.functions";
import {
	approveRoleRequest,
	listRoleRequests,
	listSignInRequests,
	refuseRoleRequest,
} from "#/server/requests.functions";
import {
	type ApproveInput,
	DecidedRequest,
	RequestCard,
} from "./-components/request-card";

/**
 * Role requests for admins (request.admin-decides): open cards to approve as
 * asked, change then approve, or refuse with a note; the last 30 days'
 * decisions; then the sign-ins waiting to be let in that asked for no role.
 * The admin check runs inside the server functions. On Cloud there are no
 * access requests: it goes to /admin.
 */
export const Route = createFileRoute("/admin/requests")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({
			data: { returnTo: "/admin/requests" },
		});
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		if (status.cloud) throw redirect({ to: "/admin" });
		await getAdminOverview();
		await Promise.all([
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.requests("open"),
				queryFn: () => listRoleRequests({ data: { status: "open" } }),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.requests("decided"),
				queryFn: () => listRoleRequests({ data: { status: "decided" } }),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.signIns,
				queryFn: () => listSignInRequests(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.accessMap,
				queryFn: () => getAccessMap(),
			}),
		]);
		return { realtime: status.realtime };
	},
	component: RequestsPage,
	errorComponent: ({ error }) => (
		<PageError title="Role requests" error={error} />
	),
});

const HOW = [
	"A device has one open request at a time. A new one replaces it.",
	"Approving sets the role at every house. With an end date, the device goes back to the role it has when you approve, or, when that role is itself temporary, to that role's own fallback.",
	"Changing a temporary role by hand, here or on All devices, cancels its end date.",
	"Approving a newcomer's request also lets them into the registry.",
	"The person gets an email when you decide, if the registry has their address.",
];

function RequestsPage() {
	const { realtime } = Route.useLoaderData();
	const poll = realtime ? false : app.pollMs;
	const open = useQuery({
		queryKey: deviceKeys.requests("open"),
		queryFn: () => listRoleRequests({ data: { status: "open" } }),
		refetchInterval: poll,
	});
	const decided = useQuery({
		queryKey: deviceKeys.requests("decided"),
		queryFn: () => listRoleRequests({ data: { status: "decided" } }),
		refetchInterval: poll,
	});
	// Sign-ins publish no realtime event, so poll for new ones.
	const signIns = useQuery({
		queryKey: deviceKeys.signIns,
		queryFn: () => listSignInRequests(),
		refetchInterval: app.pollMs,
	});
	const access = useQuery({
		queryKey: deviceKeys.accessMap,
		queryFn: () => getAccessMap(),
		refetchInterval: poll,
	});
	const cards = open.data ?? [];
	const hostNames = access.data?.hostNames ?? {};

	return (
		<div data-testid="admin-requests">
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="Role requests"
				description={
					cards.length > 0
						? `${cards.length} waiting. You get an email for each new one; the person gets one when you decide.`
						: "Nothing waiting. New requests appear here and in your email."
				}
				actions={
					<Link
						to="/admin"
						className={cn(
							buttonVariants({ variant: "outline" }),
							"max-md:min-h-11",
						)}
					>
						All devices
						<Icon name="arrow" />
					</Link>
				}
			/>
			<div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
				<div
					className="flex min-w-0 flex-col gap-4"
					data-testid="open-requests"
				>
					{open.isError ? (
						<ErrorText error={open.error} />
					) : cards.length === 0 ? (
						<EmptyState
							icon={<Icon name="home" />}
							title="No open requests"
							text={
								<>
									When someone asks for a role, their request shows here and you
									get an email.
								</>
							}
						/>
					) : (
						cards.map((card) => (
							<OpenRequest key={card.id} card={card} hostNames={hostNames} />
						))
					)}
				</div>
				<div className="flex min-w-0 flex-col gap-4">
					<Card>
						<CardContent>
							<CardTitle role="heading" aria-level={2}>
								Recent decisions
							</CardTitle>
							{(decided.data ?? []).length === 0 ? (
								<CardDescription>
									Nothing decided in the last 30 days.
								</CardDescription>
							) : (
								<ul className="mt-3" data-testid="decided-requests">
									{(decided.data ?? []).map((r) => (
										<DecidedRequest key={r.id} request={r} />
									))}
								</ul>
							)}
						</CardContent>
					</Card>
					<Card>
						<CardContent>
							<CardTitle role="heading" aria-level={2}>
								How deciding works
							</CardTitle>
							<ul className="mt-3 flex flex-col text-[15px]">
								{HOW.map((line) => (
									<li
										key={line}
										className="flex items-start gap-2.5 border-t py-2.5 first:border-t-0 first:pt-0"
									>
										<Icon
											name="check"
											size={18}
											className="mt-0.5 rounded-full bg-success-soft p-0.5 text-success"
										/>
										<span>{line}</span>
									</li>
								))}
							</ul>
						</CardContent>
					</Card>
				</div>
			</div>
			<WaitingToBeLetIn requests={signIns.data ?? []} error={signIns.error} />
		</div>
	);
}

function OpenRequest({
	card,
	hostNames,
}: {
	card: AdminRequestCard;
	hostNames: Record<string, string>;
}) {
	const queryClient = useQueryClient();
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: deviceKeys.all });
	const approve = useMutation({
		mutationFn: (input: ApproveInput) =>
			approveRoleRequest({
				data: { requestId: card.id, ...input },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	const refuse = useMutation({
		mutationFn: (note: string | null) =>
			refuseRoleRequest({
				data: { requestId: card.id, note },
				headers: writeHeaders(),
			}),
		onSettled: refresh,
	});
	return (
		<RequestCard
			card={card}
			hostNames={hostNames}
			onApprove={(input) => approve.mutate(input)}
			onRefuse={(note) => refuse.mutate(note)}
			busy={approve.isPending || refuse.isPending}
			error={approve.error ?? refuse.error}
		/>
	);
}

/**
 * People who signed in but asked for no role: letting them in makes them
 * members, and they ask for a role after. A newcomer with an open request
 * is decided on its card instead.
 */
function WaitingToBeLetIn({
	requests,
	error,
}: {
	requests: PendingRequestView[];
	error: Error | null;
}) {
	const timeZone = useTimeZone();
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState<string | null>(null);
	const approve = useMutation({
		mutationFn: (sub: string) => approveAccessRequest({ data: { sub } }),
		onMutate: (sub) => setBusy(sub),
		onSettled: () => {
			setBusy(null);
			return queryClient.invalidateQueries({ queryKey: deviceKeys.all });
		},
	});
	return (
		<section className="mt-8" data-testid="sign-ins">
			<h2 className="text-2xl font-bold">Waiting to be let in</h2>
			<p className="mt-1.5 max-w-2xl text-[15px] text-muted-foreground">
				They signed in but have not asked for a role. Letting someone in makes
				them a member; their devices stay guests until they ask for a role or
				you give one.
			</p>
			<ErrorText error={error ?? approve.error} />
			{requests.length === 0 ? (
				<p data-testid="no-requests" className="mt-3 text-muted-foreground">
					No one is waiting.
				</p>
			) : (
				<ul className="mt-3 grid gap-3 md:grid-cols-2">
					{requests.map((request) => (
						<li
							key={request.sub}
							data-testid="access-request"
							className="flex items-center justify-between gap-3 rounded-xl border bg-card px-5 py-4"
						>
							<div className="min-w-0">
								<p className="truncate font-bold">
									{request.name ?? request.username}
								</p>
								<p className="truncate text-sm text-muted-foreground">
									{request.username}
									{request.email && request.email !== request.username
										? `, ${request.email}`
										: ""}
								</p>
								<p className="text-sm text-muted-foreground">
									Signed in {formatWhen(request.requestedAt, timeZone)}
								</p>
							</div>
							<Button
								className="max-md:min-h-11"
								onClick={() => approve.mutate(request.sub)}
								disabled={busy !== null}
							>
								{busy === request.sub ? "Letting in..." : "Approve"}
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
