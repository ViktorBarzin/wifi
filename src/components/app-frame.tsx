import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { Toaster } from "@viktorbarzin/ui";
import { ModeSwitch } from "@viktorbarzin/ui/mode";
import { AppShell, type NavItem } from "@viktorbarzin/ui/shell";
import type { ReactNode, SVGProps } from "react";

import { app } from "#/app.config";
import { AppLink } from "#/components/app-link";
import { Icon } from "#/components/icon";
import { deviceKeys } from "#/lib/query-keys";
import { getNavState, type NavState } from "#/server/access.functions";

/** The app's icons in the shape the App shell's nav items take. */
function TabletIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="tablet" />;
}
function DevicesIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="devices" />;
}
function KeyIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="key" />;
}
function MapIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="map" />;
}
function UserIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="user" />;
}
function LogIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="log" />;
}
function PeopleIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="people" />;
}
function HomeIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="home" />;
}
function MergeIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="merge" />;
}
function ConflictIcon(props: SVGProps<SVGSVGElement>) {
	return <Icon {...props} name="conflict" />;
}

/** The admin pages: in the sidebar, and on a phone from the Account page. */
export const ADMIN_LINKS = [
	{ to: "/admin/requests", label: "Requests", icon: LogIcon },
	{ to: "/admin", label: "All devices", icon: DevicesIcon },
	{ to: "/admin/people", label: "People", icon: PeopleIcon },
	{ to: "/admin/sites", label: "Houses", icon: HomeIcon },
	{ to: "/admin/merges", label: "Merges", icon: MergeIcon },
	{ to: "/admin/conflicts", label: "Conflicts", icon: ConflictIcon },
] as const;

/**
 * The navigation for who is signed in: This device and Ask for everyone,
 * My devices and Roles for members, Account, and the admin pages in the
 * sidebar only (the tab bar holds five).
 */
function navItems(nav: NavState, pathname: string): NavItem[] {
	const items: NavItem[] = [
		{ label: "This device", icon: TabletIcon, to: "/" },
		...(nav.member
			? [{ label: "My devices", icon: DevicesIcon, to: "/devices" }]
			: []),
		{ label: "Ask for a role", icon: KeyIcon, to: "/request" },
		...(nav.member
			? [{ label: "Roles and networks", icon: MapIcon, to: "/access" }]
			: []),
		{ label: "Account", icon: UserIcon, to: "/account" },
		...(nav.admin
			? ADMIN_LINKS.map((link) => ({
					...link,
					label:
						link.to === "/admin/requests" && nav.openRequests
							? `Requests (${nav.openRequests})`
							: link.label,
					phone: false,
				}))
			: []),
	];
	return items.map((item) => ({
		...item,
		active:
			item.to === "/" || item.to === "/admin"
				? pathname === item.to
				: pathname === item.to || pathname.startsWith(`${item.to}/`),
	}));
}

/**
 * The frame of every page. Signed in: the App shell, with who is signed in
 * and the colour mode at the foot of the sidebar. Signed out: the app's
 * name over the page, which offers sign-in itself.
 *
 * It holds the one realtime subscription for the whole app: every write
 * publishes deviceKeys.all, so one stream invalidates every page's queries.
 */
export function AppFrame({ children }: { children: ReactNode }) {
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
	const page = (
		<div className="mx-auto w-full max-w-6xl px-4 pt-4 pb-8 md:px-6 md:pt-6">
			{children}
		</div>
	);
	if (!nav?.signedIn)
		return (
			<>
				<div data-app-root="" className="flex min-h-svh flex-col">
					<header className="border-b">
						<div className="mx-auto flex h-14 w-full max-w-6xl items-center px-4 md:px-6">
							<Link to="/" className="font-heading font-semibold">
								{app.displayName}
							</Link>
						</div>
					</header>
					<main>{page}</main>
				</div>
				<Toaster />
			</>
		);
	return (
		<AppShell
			appName={
				<Link to="/" className="font-heading font-semibold">
					{app.displayName}
				</Link>
			}
			nav={navItems(nav, pathname)}
			LinkComponent={AppLink}
			sidebarFooter={
				<div className="flex flex-col gap-2 px-2 pb-1 group-data-[collapsible=icon]:hidden">
					<span
						data-testid="username"
						className="truncate text-sm font-medium"
						title={nav.username ?? undefined}
					>
						{nav.username}
					</span>
					<ModeSwitch />
				</div>
			}
		>
			{page}
		</AppShell>
	);
}
