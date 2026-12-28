import { formatEndDate } from "#/components/registry";
import type { Role } from "#/lib/roles";

/** "storage until 3 Jan, then guest", or the role alone when it has no end date. */
export function temporaryRoleText(
	role: Role | null,
	endsAt: string | null,
	fallback: Role | null,
): string {
	const name = role ?? "guest";
	if (endsAt === null) return name;
	return `${name} until ${formatEndDate(endsAt)}, then ${fallback ?? "guest"}`;
}

/** A device's role with its end date and fallback (role.end-date). */
export function TemporaryRole({
	role,
	endsAt,
	fallback,
}: {
	role: Role | null;
	endsAt: string | null;
	fallback: Role | null;
}) {
	return (
		<span data-testid="temporary-role" data-temporary={endsAt !== null}>
			{temporaryRoleText(role, endsAt, fallback)}
		</span>
	);
}
