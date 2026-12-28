import { cn } from "@viktorbarzin/ui";
import { KeyGlyph, RingGlyph } from "#/components/icon";
import type { Role } from "#/lib/roles";

/**
 * A role as a coloured chip with a key; no role (null) is a guest, drawn
 * with a dashed ring. Each role has its own colour pair (styles.css).
 */
export function RoleBadge({
	role,
	size = "sm",
	className,
}: {
	role: Role | "guest" | null;
	size?: "sm" | "md";
	className?: string;
}) {
	const name = role ?? "guest";
	return (
		<span
			data-role={name}
			data-testid="role-badge"
			className={cn(
				"inline-flex w-max items-center gap-1.5 rounded-full bg-role-soft font-bold whitespace-nowrap text-role",
				size === "md"
					? "px-3.5 py-1 text-base"
					: "py-0.5 pr-2.5 pl-2 text-sm leading-[1.55]",
				name === "guest" && "border border-dashed border-role/50",
				className,
			)}
		>
			{name === "guest" ? <RingGlyph /> : <KeyGlyph />}
			{name}
		</span>
	);
}
