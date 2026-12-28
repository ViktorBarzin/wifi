import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * The old waiting page. Signing in sends a newcomer here, so it forwards to
 * the request form, which is now the way in (research R13,
 * request.newcomer-admitted).
 */
export const Route = createFileRoute("/pending")({
	beforeLoad: () => {
		throw redirect({ to: "/request" });
	},
});
