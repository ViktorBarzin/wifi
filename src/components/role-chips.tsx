import { cn } from "@viktorbarzin/ui";
import { useId } from "react";
import type { RoleOrGuest } from "#/lib/access";
import { ROLES_BY_ACCESS } from "#/lib/roles";
import { RoleBadge } from "./role-badge";

/** Guest first, then each role up to admin, as in mock D's picker. */
const ORDER: readonly RoleOrGuest[] = [...ROLES_BY_ACCESS].reverse();

/** Pick one role (or guest) from a row of chips: a radio group. */
export function RoleChips({
	value,
	onChange,
	label = "Role",
}: {
	value: RoleOrGuest;
	onChange: (role: RoleOrGuest) => void;
	label?: string;
}) {
	const name = useId();
	return (
		<fieldset className="flex flex-wrap gap-2" data-testid="role-chips">
			<legend className="sr-only">{label}</legend>
			{ORDER.map((role) => (
				<label key={role} className="cursor-pointer">
					<input
						type="radio"
						name={name}
						value={role}
						checked={value === role}
						onChange={() => onChange(role)}
						className="peer sr-only"
					/>
					<span
						data-role={role}
						className={cn(
							"block rounded-full border-2 border-transparent shadow-[0_0_0_1px_var(--border)] transition-colors peer-checked:border-role peer-checked:shadow-none peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring",
						)}
					>
						<RoleBadge
							role={role}
							size="md"
							className={cn(value === role ? "" : "bg-card")}
						/>
					</span>
				</label>
			))}
		</fieldset>
	);
}
