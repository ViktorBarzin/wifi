import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { buttonVariants, cn, Field, FieldLabel } from "@viktorbarzin/ui";
import { ModeSwitch } from "@viktorbarzin/ui/mode";
import { SettingsSection } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";

import { navQuery, requireSignedIn } from "./-components/queries";

/**
 * The person's account: who is signed in and as what, sign-out, the colour
 * mode (light, dark or the device's, remembered in this browser).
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
						className={cn(buttonVariants({ variant: "outline" }), "self-start")}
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
		</div>
	);
}
