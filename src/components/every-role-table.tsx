import type { HostNames } from "#/lib/access";
import { ROLE_SUMMARY, ROLES_BY_ACCESS } from "#/lib/roles";
import { RoleBadge } from "./role-badge";
import { RoleReachList } from "./role-reach-list";

/** Every role, from most access to least: its badge, a few words, and what it adds. */
export function EveryRoleTable({ hostNames }: { hostNames: HostNames }) {
	return (
		<ul data-testid="every-role" className="divide-y">
			{ROLES_BY_ACCESS.map((role) => (
				<li
					key={role}
					data-testid="role-row"
					data-role={role}
					className="grid gap-x-6 gap-y-1.5 py-3.5 sm:grid-cols-[130px_190px_1fr] sm:items-start"
				>
					<span>
						<RoleBadge role={role} />
					</span>
					<span className="text-[15px]">{ROLE_SUMMARY[role]}</span>
					<RoleReachList role={role} hostNames={hostNames} />
				</li>
			))}
		</ul>
	);
}
