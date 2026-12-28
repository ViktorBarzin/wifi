/**
 * The member pages' queries, built once so the loader and the component use
 * the same key and function, and the guards every member page shares.
 */
import { queryOptions } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";

import { app } from "#/app.config";
import { deviceKeys } from "#/lib/query-keys";
import { getNavState, type NavState } from "#/server/access.functions";
import { getAccessMap } from "#/server/access-map.functions";
import { thisDevice } from "#/server/registry.functions";
import { getRequestPage, listMyRequests } from "#/server/requests.functions";

/** The navigation state for a path; the root loader and AppShell read the same key. */
export const navQuery = (path: string) =>
	queryOptions({
		queryKey: deviceKeys.nav(path),
		queryFn: () => getNavState({ data: { returnTo: path } }),
	});

export const thisDeviceQuery = queryOptions({
	queryKey: deviceKeys.thisDevice,
	queryFn: () => thisDevice(),
});

export const requestPageQuery = queryOptions({
	queryKey: deviceKeys.requestPage,
	queryFn: () => getRequestPage(),
});

export const myRequestsQuery = queryOptions({
	queryKey: deviceKeys.myRequests,
	queryFn: () => listMyRequests(),
});

export const accessMapQuery = queryOptions({
	queryKey: deviceKeys.accessMap,
	queryFn: () => getAccessMap(),
});

/**
 * Refetch on a timer unless AppShell's stream invalidates, which it does for
 * members with realtime on. A newcomer has no stream, so their pages poll.
 */
export function pollMs(nav: NavState | undefined): number | false {
	return nav?.member && nav.realtime ? false : app.pollMs;
}

/** Signed out: off to sign-in, and back here after. */
export function requireSignedIn(nav: NavState): void {
	if (!nav.signedIn)
		throw redirect({ href: nav.signInUrl, reloadDocument: true });
}

/** A page for members only: a newcomer goes to the request form, their way in. */
export function requireMemberPage(nav: NavState): void {
	requireSignedIn(nav);
	if (!nav.member) throw redirect({ to: "/request" });
}
