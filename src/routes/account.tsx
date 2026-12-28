import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { buttonVariants, cn, Field, FieldLabel } from "@viktorbarzin/ui";
import { ModeSwitch } from "@viktorbarzin/ui/mode";
import { SettingsSection } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";

import { ADMIN_LINKS } from "#/components/app-frame";
import { navQuery, requireSignedIn } from "./-components/queries";

/**
 * The person's account: who is signed in and as what, sign-out, the colour
 * mode (light, dark or the device's, remembered in this browser) and, for
 * admins, the admin pages, which a phone's tab bar has no room for.
 */
export const Route = createFileRoute("/account")({
	loader: async ({ context }) => {
		requireSignedIn(
			await context.queryClient.ensureQueryData(navQuery("/account")),
		);
	},
	component: AccountPage,
});

function AccountPage() {
	const nav = useQuery(navQuery("/account")).data;
	if (!nav) return null;
	return (
		<div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
			<PageHeader className="px-0 pb-0 md:px-0 md:pb-0" title="Account" />
			<SettingsSection
				title="Signed in"
				description={`${nav.username ?? ""}, ${
					nav.admin ? "admin" : nav.member ? "member" : "waiting to be let in"
				}`}
			>
				{nav.signOutUrl ? (
					<a
						href={nav.signOutUrl}
						className={cn(
							buttonVariants({ variant: "outline" }),
							"self-start max-md:min-h-11",
						)}
					>
						Sign out
					</a>
				) : null}
			</SettingsSection>
			<SettingsSection title="Appearance">
				<Field orientation="horizontal">
					<FieldLabel>Colour mode</FieldLabel>
					<ModeSwitch />
				</Field>
			</SettingsSection>
			{nav.admin ? (
				<SettingsSection title="Admin">
					<nav aria-label="Admin" className="flex flex-col">
						{ADMIN_LINKS.map((link) => (
							<Link
								key={link.to}
								to={link.to}
								className="flex min-h-11 items-center gap-3 rounded-md px-2 text-sm hover:bg-muted"
							>
								<link.icon className="size-4 text-muted-foreground" />
								{link.label}
								{link.to === "/admin/requests" && nav.openRequests
									? ` (${nav.openRequests})`
									: null}
							</Link>
						))}
					</nav>
				</SettingsSection>
			) : null}
		</div>
	);
}
