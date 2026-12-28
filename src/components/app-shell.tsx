import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { type ReactNode, useEffect, useRef } from "react";

import { app } from "#/app.config";
import { Icon, type IconName } from "#/components/ui/icon";
import { deviceKeys } from "#/lib/query-keys";
import { cn } from "#/lib/utils";
import { getNavState, type NavState } from "#/server/access.functions";

/** The app's mark from design mock A: a house with a Wi-Fi wave. */
function BrandMark() {
	return (
		<svg
			aria-hidden="true"
			width="34"
			height="37"
			viewBox="0 0 40 40"
			className="shrink-0 max-md:w-7"
		>
			<path
				fill="var(--primary)"
				d="M2 17Q2 14 5 12L17 3Q20 1 23 3L35 12Q38 14 38 17V33Q38 38 33 38H7Q2 38 2 33Z"
			/>
			<path
				d="M10 20Q20 12 30 20M14 25Q20 20 26 25"
				stroke="var(--primary-foreground)"
				strokeWidth="3"
				strokeLinecap="round"
				fill="none"
			/>
			<circle cx="20" cy="30" r="2.2" fill="var(--primary-foreground)" />
		</svg>
	);
}

/**
 * A menu that opens under its button: a native <details>, closed again on
 * navigation (a pick) and on a click outside it.
 */
function Menu({
	label,
	summary,
	active,
	children,
	className,
}: {
	label: string;
	summary: ReactNode;
	active?: boolean;
	children: ReactNode;
	className?: string;
}) {
	const ref = useRef<HTMLDetailsElement>(null);
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	// biome-ignore lint/correctness/useExhaustiveDependencies: close on every navigation.
	useEffect(() => {
		if (ref.current) ref.current.open = false;
	}, [pathname]);
	useEffect(() => {
		const close = (event: MouseEvent) => {
			const el = ref.current;
			if (el?.open && !el.contains(event.target as Node)) el.open = false;
		};
		document.addEventListener("click", close);
		return () => document.removeEventListener("click", close);
	}, []);
	return (
		<details ref={ref} className={cn("relative", className)}>
			<summary
				aria-label={label}
				className={cn(
					"flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-[15px] font-semibold tracking-[-0.015em] text-muted-foreground hover:text-primary",
					active && "text-primary",
				)}
			>
				{summary}
			</summary>
			<div className="absolute top-full right-0 z-20 flex w-56 flex-col rounded-lg border bg-card p-1.5 shadow-[0_10px_24px_#242f2b14]">
				{children}
			</div>
		</details>
	);
}

const menuItem =
	"flex min-h-11 items-center justify-between gap-2 rounded-sm px-3 text-[15px] hover:bg-background aria-[current=page]:bg-background aria-[current=page]:font-semibold";

function NavItem({
	to,
	icon,
	short,
	long,
	exact,
}: {
	to: "/" | "/devices" | "/request" | "/access";
	icon: IconName;
	short: string;
	long?: string;
	exact?: boolean;
}) {
	return (
		<Link
			to={to}
			activeOptions={{ exact: exact ?? false }}
			className={cn(
				"relative flex items-center gap-1.5 text-[15px] font-semibold tracking-[-0.015em] whitespace-nowrap text-muted-foreground hover:text-primary aria-[current=page]:text-primary",
				"after:absolute after:inset-x-0 after:-bottom-px after:h-[3px] after:rounded-full after:bg-primary after:opacity-0 aria-[current=page]:after:opacity-100",
				"max-md:flex-1 max-md:flex-col max-md:gap-1 max-md:pt-2.5 max-md:pb-2 max-md:text-xs max-md:after:inset-x-[14%]",
			)}
		>
			<Icon name={icon} size={18} className="max-md:size-[22px]" />
			<span>
				{short}
				{long ? <span className="max-md:hidden">{long}</span> : null}
			</span>
		</Link>
	);
}

/**
 * The frame of every page (design mock A): the brand, the top navigation
 * (This device, My devices, Ask for a role, Roles and networks), an Admin
 * menu for admins with the open request count, and who is signed in. On a
 * phone the links sit in a row of their own under the brand.
 *
 * It holds the one realtime subscription for the whole app: every write
 * publishes deviceKeys.all, so one stream invalidates every page's queries.
 */
export function AppShell({ children }: { children: ReactNode }) {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: deviceKeys.nav(pathname),
		queryFn: () => getNavState({ data: { returnTo: pathname } }),
		placeholderData: keepPreviousData,
		// A newcomer polls so the menu turns into the member's once they are let
		// in; an admin polls for the request count only while realtime is off.
		refetchInterval: (q) => {
			const d = q.state.data;
			if (d?.waiting) return app.pollMs;
			return d?.admin && !d.realtime ? app.pollMs : false;
		},
	});
	const nav: NavState | undefined = query.data;
	// The stream is for members only: /api/events answers 403 to a newcomer.
	// Once a newcomer is let in, the stream opens and its first open refetches
	// every query on screen.
	useRealtimeInvalidation({
		queryClient,
		enabled: Boolean(nav?.member && nav.realtime),
	});
	return (
		<>
			<header className="border-b bg-header max-md:sticky max-md:top-0 max-md:z-30">
				<div className="mx-auto flex w-[min(1190px,94%)] items-stretch justify-between gap-x-6 max-md:w-[92%] max-md:flex-wrap max-md:pt-1.5 md:h-20">
					<Link
						to="/"
						className="flex items-center gap-2.5 py-2 text-[21px] font-bold tracking-[-0.04em] max-md:text-[19px]"
					>
						<BrandMark />
						{app.displayName}
					</Link>
					{nav?.signedIn ? (
						<nav
							aria-label="Main"
							className="flex items-stretch gap-[clamp(16px,2.1vw,38px)] max-md:order-3 max-md:w-full max-md:justify-between max-md:gap-0"
						>
							<NavItem to="/" icon="tablet" short="This device" exact />
							{nav.member ? (
								<NavItem to="/devices" icon="devices" short="My devices" />
							) : null}
							<NavItem
								to="/request"
								icon="key"
								short="Ask"
								long=" for a role"
							/>
							{nav.member ? (
								<NavItem
									to="/access"
									icon="map"
									short="Roles"
									long=" and networks"
								/>
							) : null}
						</nav>
					) : null}
					<div className="flex items-center gap-3">
						{nav?.admin ? (
							<AdminMenu
								openRequests={nav.openRequests}
								active={pathname.startsWith("/admin")}
							/>
						) : null}
						{nav?.signedIn ? (
							<ProfileMenu nav={nav} />
						) : nav ? (
							<a
								href={nav.signInUrl}
								className="inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-[15px] font-bold text-primary-foreground hover:bg-primary-hover"
							>
								<Icon name="user" size={18} />
								Sign in
							</a>
						) : null}
					</div>
				</div>
			</header>
			<main className="mx-auto mt-5 mb-7 w-[min(1080px,92%)] md:mt-10 md:mb-18">
				{children}
			</main>
		</>
	);
}

const ADMIN_LINKS = [
	{ to: "/admin", label: "All devices", icon: "devices" },
	{ to: "/admin/people", label: "People", icon: "people" },
	{ to: "/admin/sites", label: "Houses", icon: "home" },
	{ to: "/admin/merges", label: "Merges", icon: "merge" },
	{ to: "/admin/conflicts", label: "Conflicts", icon: "conflict" },
] as const;

function AdminMenu({
	openRequests,
	active,
}: {
	openRequests: number | null;
	active: boolean;
}) {
	return (
		<Menu
			label="Admin"
			active={active}
			summary={
				<>
					<Icon name="shield" size={18} className="max-md:hidden" />
					Admin
					{openRequests ? (
						<span
							data-testid="nav-open-requests"
							className="rounded-full bg-honey px-2 text-xs leading-5 font-bold text-gold"
						>
							{openRequests}
						</span>
					) : null}
					<Icon name="down" size={15} />
				</>
			}
		>
			<Link to="/admin/requests" className={menuItem}>
				Requests
				{openRequests ? (
					<span className="rounded-full bg-honey px-2 text-xs leading-5 font-bold text-gold">
						{openRequests}
					</span>
				) : (
					<Icon name="key" size={17} className="text-muted-foreground" />
				)}
			</Link>
			{ADMIN_LINKS.map((link) => (
				<Link
					key={link.to}
					to={link.to}
					activeOptions={{ exact: true }}
					className={menuItem}
				>
					{link.label}
					<Icon name={link.icon} size={17} className="text-muted-foreground" />
				</Link>
			))}
		</Menu>
	);
}

function ProfileMenu({ nav }: { nav: NavState }) {
	const name = nav.username ?? "";
	return (
		<Menu
			label={`Signed in as ${name}`}
			className="border-l pl-4 max-md:border-0 max-md:pl-0"
			summary={
				<span className="flex items-center gap-2 font-bold text-foreground">
					<span
						aria-hidden="true"
						className={cn(
							"grid size-9 place-items-center rounded-full font-bold max-md:size-8",
							nav.admin
								? "bg-mint text-leaf"
								: "bg-[#eddff4] text-[#684775] dark:bg-[#382645] dark:text-[#d3a5ee]",
						)}
					>
						{name.slice(0, 1).toUpperCase()}
					</span>
					<span
						data-testid="username"
						className="max-w-32 truncate max-[370px]:hidden"
					>
						{name}
					</span>
				</span>
			}
		>
			<p className="px-3 py-2 text-sm text-muted-foreground">
				{nav.admin ? "Admin" : nav.member ? "Member" : "Waiting to be let in"}
			</p>
			{nav.signOutUrl ? (
				<a href={nav.signOutUrl} className={menuItem}>
					Sign out
					<Icon name="signOut" size={17} className="text-muted-foreground" />
				</a>
			) : null}
		</Menu>
	);
}
