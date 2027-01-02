import { cn, Label, RadioGroup, RadioGroupItem } from "@viktorbarzin/ui";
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
				<Label
					key={role}
					data-role={role}
					className="cursor-pointer gap-1.5 rounded-full border-2 border-transparent pl-2 shadow-[0_0_0_1px_var(--border)] transition-colors has-[:checked]:border-role has-[:checked]:shadow-none has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
				>
					<RadioGroupItem value={role} />
					<RoleBadge
						role={role}
						size="md"
						className={cn(value !== role && "bg-card")}
					/>
				</Label>
			))}
		</RadioGroup>
	);
}
