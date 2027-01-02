import { Label, RadioGroup, RadioGroupItem } from "@viktorbarzin/ui";
import { useId } from "react";
import type { RoleOrGuest } from "#/lib/access";
import { ROLES_BY_ACCESS } from "#/lib/roles";
import { RoleBadge } from "./role-badge";

/** Guest first, then each role up to admin, as in mock D's picker. */
const ORDER: readonly RoleOrGuest[] = [...ROLES_BY_ACCESS].reverse();

/** Pick one role (or guest) from a row of role chips: a radio group. */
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
		<RadioGroup
			aria-label={label}
			name={name}
			value={value}
			onValueChange={(next) => {
				const picked = ORDER.find((role) => role === next);
				if (picked) onChange(picked);
			}}
			className="flex flex-wrap gap-x-5 gap-y-3"
			data-testid="role-chips"
		>
			{ORDER.map((role) => (
				<Label key={role}>
					<RadioGroupItem value={role} />
					<RoleBadge role={role} size="md" />
				</Label>
			))}
		</RadioGroup>
	);
}
