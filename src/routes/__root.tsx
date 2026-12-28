import type { QueryClient } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	HeadContent,
	Outlet,
	Scripts,
} from "@tanstack/react-router";
import type { ReactNode } from "react";

import { app } from "#/app.config";
import { AppShell } from "#/components/app-shell";
import { Telemetry } from "#/components/telemetry";
import { deviceKeys } from "#/lib/query-keys";
import { getNavState } from "#/server/access.functions";
import { getTelemetrySettings } from "#/server/telemetry.functions";
import appCss from "../styles.css?url";

interface RouterContext {
	queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ name: "color-scheme", content: "light dark" },
			{ title: app.displayName },
		],
		links: [
			{ rel: "stylesheet", href: appCss },
			{ rel: "icon", href: "/favicon.ico" },
		],
	}),
	// Telemetry settings, once per document load (sign-in reloads the page),
	// and the first page's navigation state, so the header renders on the server.
	loader: async ({ context, location }) => {
		const [telemetry] = await Promise.all([
			getTelemetrySettings(),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.nav(location.pathname),
				queryFn: () => getNavState({ data: { returnTo: location.pathname } }),
			}),
		]);
		return telemetry;
	},
	staleTime: Number.POSITIVE_INFINITY,
	shellComponent: RootDocument,
	component: Root,
});

function Root() {
	return (
		<>
			<Telemetry settings={Route.useLoaderData()} />
			<AppShell>
				<Outlet />
			</AppShell>
		</>
	);
}

function RootDocument({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<Scripts />
			</body>
		</html>
	);
}
