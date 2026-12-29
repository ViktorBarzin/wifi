import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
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
import { networkTitle } from "#/components/house-map";
import { Icon } from "#/components/icon";
import { ErrorText, writeHeaders } from "#/components/registry";
import { RequestTimeline } from "#/components/request-timeline";
import { RoleReachList } from "#/components/role-reach-list";
import { networkOf } from "#/lib/access";
import { deviceKeys } from "#/lib/query-keys";
import type { RoleRequestView, ThisDeviceView } from "#/lib/registry";
import { type Role, roleOf } from "#/lib/roles";
import type { NavState } from "#/server/access.functions";
import { claimThisDevice, setOwnRole } from "#/server/registry.functions";
import { withdrawRoleRequest } from "#/server/requests.functions";
import { DeviceHero } from "./-components/device-hero";
import { OtherRoles } from "./-components/other-roles";
import {
	accessMapQuery,
	myRequestsQuery,
	navQuery,
	pollMs,
	thisDeviceQuery,
} from "./-components/queries";
import { Suggestions } from "./-components/suggestions";

/**
 * "This device": the Known device the request comes from (by its address on
 * the main LAN of any site), its role and what that reaches now, the one-tap
 * own role (edit.own-role-self-service), claim (edit.claim-unowned), the
 * device's open role request, what another role would add, and merge
 * suggestions (edit.owner-names-merges). Anyone sees the device; a
 * signed-out visitor gets the landing and a sign-in link.
 */
export const Route = createFileRoute("/")({
	loader: async ({ context }) => {
		const qc = context.queryClient;
		const [nav] = await Promise.all([
			qc.ensureQueryData(navQuery("/")),
			qc.ensureQueryData(thisDeviceQuery),
		]);
		if (nav.signedIn)
			await Promise.all([
				qc.ensureQueryData(myRequestsQuery),
				nav.member ? qc.ensureQueryData(accessMapQuery) : null,
			]);
	},
	component: Home,
});

function Home() {
	const nav = useQuery(navQuery("/")).data;
	const page = useQuery({
		...thisDeviceQuery,
		refetchInterval: nav?.signedIn ? pollMs(nav) : false,
	});
	const map = useQuery({ ...accessMapQuery, enabled: nav?.member === true });
	const mine = useQuery({ ...myRequestsQuery, enabled: !!nav?.signedIn });
	const data = page.data;
	if (!nav || !data) return null;
	const here = data.here;

	if (!nav.signedIn) return <Landing nav={nav} here={here} />;

	if (!here)
		return (
			<EmptyState
				icon={<Icon name="home" />}
				title="This device is not on a home network"
				action={
					nav.member ? (
						<Link
							to="/devices"
							className={cn(
								buttonVariants({ variant: "outline" }),
								"max-md:min-h-11",
							)}
						>
							See my devices
						</Link>
					) : null
				}
				text={
					<p data-testid="device-unknown">
						{data.ip ? `Its address is ${data.ip}. ` : ""}Open this page on a
						device connected to the home Wi-Fi of any house to see its role and
						change it.
					</p>
				}
			/>
		);

	const net = map.data ? networkOf(here.ip, map.data.networks) : null;
	const myOpen =
		data.openRequest !== null &&
		(mine.data ?? []).some((r) => r.id === data.openRequest?.id);
	return (
		<div className="flex flex-col gap-5 md:gap-6">
			<DeviceHero here={here} network={net ? networkTitle(net) : here.ip} />
			{/* Two columns; on a phone one, in the order the cards' order classes give. */}
			<div className="grid gap-5 md:grid-cols-2 md:gap-6">
				<div className="flex min-w-0 flex-col gap-5 max-md:contents md:gap-6">
					<Card data-testid="reaches-now" className="order-1">
						<CardContent>
							<CardTitle role="heading" aria-level={2}>
								What it reaches now
							</CardTitle>
							<CardDescription>
								{here.device.role === null
									? "No role yet, so it is a guest."
									: `As ${here.device.role}, at every house and on the tailnet.`}
							</CardDescription>
							<div className="mt-4">
								<RoleReachList
									role={here.device.role ?? "guest"}
									hostNames={data.hostNames}
									showBasics
								/>
							</div>
							{nav.member ? (
								<Link
									to="/access"
									className="mt-4 inline-flex items-center gap-2 font-bold text-primary hover:underline"
								>
									Compare roles and networks
									<Icon name="arrow" size={18} />
								</Link>
							) : null}
						</CardContent>
					</Card>
					{nav.member ? (
						<Card className="order-4">
							<CardContent>
								<CardTitle role="heading" aria-level={2}>
									What another role would add
								</CardTitle>
								<div className="mt-2">
									<OtherRoles
										deviceId={here.device.id}
										current={here.device.role}
										hostNames={data.hostNames}
									/>
								</div>
								<Link
									to="/request"
									search={{ device: here.device.id }}
									className={cn(buttonVariants(), "mt-4 max-md:min-h-11")}
								>
									Ask for another role
								</Link>
							</CardContent>
						</Card>
					) : null}
				</div>
				<div className="order-2 flex min-w-0 flex-col gap-5 md:gap-6">
					{data.openRequest ? (
						<OpenRequest request={data.openRequest} mine={myOpen} />
					) : null}
					{nav.member ? (
						<OwnRole nav={nav} here={here} personId={data.personId} />
					) : (
						<Newcomer deviceId={here.device.id} />
					)}
				</div>
			</div>
			<Suggestions
				suggestions={data.suggestions}
				personId={data.personId}
				admin={nav.admin}
			/>
		</div>
	);
}

/** Signed out: the device (anyone may see it) and a way to sign in. */
function Landing({
	nav,
	here,
}: {
	nav: NavState;
	here: ThisDeviceView | null;
}) {
	const signIn = (
		<a
			href={nav.signInUrl}
			className={cn(buttonVariants({ size: "lg" }), "max-md:min-h-11")}
		>
			<Icon name="user" size={18} />
			Sign in
		</a>
	);
	if (!here)
		return (
			<EmptyState
				icon={<Icon name="home" />}
				title="Your devices and their roles"
				action={signIn}
				text={
					<p data-testid="device-unknown">
						This device is not on the home Wi-Fi of any house. Sign in to see
						the devices you own and ask for a role.
					</p>
				}
			/>
		);
	return (
		<div className="flex flex-col gap-5 md:gap-6">
			<DeviceHero here={here} network={here.ip} />
			<Card>
				<CardContent className="flex flex-wrap items-center justify-between gap-4">
					<div>
						<CardTitle role="heading" aria-level={2}>
							Sign in to use your role on this device
						</CardTitle>
						<CardDescription>
							A role decides what a device reaches beyond the basics. Sign in to
							give this device your role or ask for another one.
						</CardDescription>
					</div>
					{signIn}
				</CardContent>
			</Card>
		</div>
	);
}

/** The device's open role request as a timeline; its asker may withdraw it. */
function OpenRequest({
	request,
	mine,
}: {
	request: RoleRequestView;
	mine: boolean;
}) {
	const queryClient = useQueryClient();
	const withdraw = useMutation({
		mutationFn: () =>
			withdrawRoleRequest({
				data: { requestId: request.id },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<Card data-testid="open-request" className="bg-warning-soft/50">
			<CardContent>
				<CardTitle role="heading" aria-level={2} className="mb-3">
					{mine ? "Your request" : `${request.requesterName}'s request`}
				</CardTitle>
				<RequestTimeline
					request={request}
					onWithdraw={
						mine && !withdraw.isPending ? () => withdraw.mutate() : undefined
					}
				/>
				{mine && request.deviceId ? (
					<Link
						to="/request"
						search={{ device: request.deviceId }}
						className="mt-3 inline-flex items-center gap-2 font-bold text-primary hover:underline"
					>
						Change the request
						<Icon name="arrow" size={18} />
					</Link>
				) : null}
				<ErrorText error={withdraw.error} />
			</CardContent>
		</Card>
	);
}

/**
 * Mock D's "Skip the wait": a member gives the device they are on their own
 * role, or makes it a guest, in one tap, and claims it when nobody owns it.
 */
function OwnRole({
	nav,
	here,
	personId,
}: {
	nav: NavState;
	here: ThisDeviceView;
	personId: string | null;
}) {
	const queryClient = useQueryClient();
	const mine = roleOf({ member: nav.member, admin: nav.admin });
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
	const hasMine = current === mine && here.device.roleEndsAt === null;
	return (
		<Card
			data-testid="own-role"
			className="border-success-soft bg-success-soft/60"
		>
			<CardContent>
				<CardTitle role="heading" aria-level={2}>
					{hasMine ? "It has your role" : "Skip the wait"}
				</CardTitle>
				<p className="mt-2 text-[15px]">
					{hasMine ? (
						<>
							This device has your own role, <b>{mine}</b>. You can make it a
							guest again at any time.
						</>
					) : (
						<>
							<b>{mine}</b> is your own role. You can give it to the device you
							are on yourself, no request needed.
							{here.device.roleEndsAt !== null && current === mine
								? " That also removes its end date."
								: ""}
						</>
					)}
				</p>
				{owner !== null && owner.id === personId ? (
					<p className="mt-3 flex items-center gap-2 text-sm text-success">
						<Icon name="check" size={17} />
						This device is yours.
					</p>
				) : null}
				<div className="mt-4 flex flex-wrap gap-2">
					{claimable ? (
						<Button
							className="max-md:min-h-11"
							variant="outline"
							disabled={claim.isPending}
							onClick={() => claim.mutate()}
						>
							Claim this device as mine
						</Button>
					) : null}
					{hasMine ? null : (
						<Button
							className="max-md:min-h-11"
							disabled={set.isPending}
							onClick={() => set.mutate(mine)}
						>
							<Icon name="key" size={18} />
							Give this device my role ({mine})
						</Button>
					)}
					<Button
						className="max-md:min-h-11"
						variant="outline"
						disabled={set.isPending || current === null}
						onClick={() => set.mutate(null)}
					>
						Make this device a guest
					</Button>
				</div>
				{set.isError ? (
					<p role="alert" className="mt-2 text-sm text-destructive">
						Could not change the role: {set.error.message}
					</p>
				) : null}
				<ErrorText error={claim.error} />
			</CardContent>
		</Card>
	);
}

/** Signed in, not let in yet: the request form is the way in (request.newcomer-admitted). */
function Newcomer({ deviceId }: { deviceId: string }) {
	return (
		<Card
			data-testid="newcomer"
			className="border-warning-soft bg-warning-soft/50"
		>
			<CardContent>
				<CardTitle role="heading" aria-level={2}>
					You are not let in yet
				</CardTitle>
				<p className="mt-2 text-[15px]">
					Ask for a role for this device. An admin decides; approving also lets
					you in.
				</p>
				<Link
					to="/request"
					search={{ device: deviceId }}
					className={cn(buttonVariants(), "mt-4 max-md:min-h-11")}
				>
					<Icon name="key" size={18} />
					Ask for a role
				</Link>
			</CardContent>
		</Card>
	);
}
