import type { Role } from "#/lib/roles";
import { formatEndDate, useTimeZone } from "#/lib/time-zone";

/** "storage until 3 Jan, then guest", or the role alone when it has no end date. */
export function temporaryRoleText(
	role: Role | null,
	endsAt: string | null,
	fallback: Role | null,
	timeZone: string,
): string {
	const name = role ?? "guest";
	if (endsAt === null) return name;
	return `${name} until ${formatEndDate(endsAt, timeZone)}, then ${fallback ?? "guest"}`;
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
	const timeZone = useTimeZone();
	return (
		<span data-testid="temporary-role" data-temporary={endsAt !== null}>
			{temporaryRoleText(role, endsAt, fallback, timeZone)}
		</span>
	);
}
