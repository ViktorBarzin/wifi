import { Link } from "@tanstack/react-router";

import { RoleBadge } from "#/components/role-badge";
import { destinationList } from "#/components/role-reach-list";
import { Icon } from "#/components/ui/icon";
import {
	addsNothing,
	compareRoles,
	type HostNames,
	type RoleOrGuest,
} from "#/lib/access";
import { ROLE_SUMMARY, ROLES_BY_ACCESS, type Role } from "#/lib/roles";

/** The roles a person may ask for, least access first, as mock D lists them. */
export const ASKABLE_ROLES: readonly Role[] = [...ROLES_BY_ACCESS]
	.reverse()
	.filter((r): r is Role => r !== "guest");

/**
 * What moving from one role to another adds, in words
 * (access.role-compare): "Adds file-server: file shares", or for several
 * "Adds a: x; b: y, z; and c: w".
 */
export function addsText(
	from: RoleOrGuest,
	to: RoleOrGuest,
	names: HostNames,
): string {
	if (addsNothing(to)) return "Adds nothing beyond the basics today";
	const { adds } = compareRoles(from, to, names);
	if (adds.length === 0) return `Adds nothing to what ${from} reaches`;
	return `Adds ${destinationList(adds)}`;
}

/**
 * Mock D's "What another role would add": each other role, its few words
 * and what it adds to the device's role now, each a link to ask for it.
 */
export function OtherRoles({
	deviceId,
	current,
	hostNames,
}: {
	deviceId: string;
	current: Role | null;
	hostNames: HostNames;
}) {
	const from: RoleOrGuest = current ?? "guest";
	return (
		<ul data-testid="other-roles" className="divide-y">
			{ASKABLE_ROLES.filter((r) => r !== current).map((role) => (
				<li key={role}>
					<Link
						to="/request"
						search={{ device: deviceId, role }}
						data-role={role}
						className="group grid grid-cols-[110px_1fr_auto] items-start gap-x-4 gap-y-1 py-3.5 max-sm:grid-cols-[1fr_auto]"
					>
						<span className="max-sm:col-span-2">
							<RoleBadge role={role} />
						</span>
						<span className="min-w-0 text-[15px]">
							<span className="block text-muted-foreground">
								{ROLE_SUMMARY[role]}
							</span>
							<span className="block font-semibold [overflow-wrap:anywhere] group-hover:text-primary">
								{addsText(from, role, hostNames)}
							</span>
						</span>
						<Icon
							name="right"
							size={18}
							className="mt-1 text-muted-foreground group-hover:text-primary"
						/>
					</Link>
				</li>
			))}
		</ul>
	);
}
