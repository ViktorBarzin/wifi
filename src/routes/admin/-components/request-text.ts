/**
 * The sentences on an admin's request card (spec US9, mock D "Role
 * requests"). Pure, so each rule is tested without a browser.
 */
import { destinationList } from "#/components/role-reach-list";
import { compareRoles, type HostNames, siteLabel } from "#/lib/access";
import {
	type AdminRequestCard,
	fallbackAfterApproval,
	type RoleRequestView,
} from "#/lib/registry";
import type { Role } from "#/lib/roles";
import { formatEndDate } from "#/lib/time-zone";

/** "until 4 Jan", or "no end date". */
export function endText(endsAt: string | null, timeZone: string): string {
	return endsAt === null
		? "no end date"
		: `until ${formatEndDate(endsAt, timeZone)}`;
}

/** The device's label on a card: the live device's, else the name kept at ask time. */
export function cardDevice(card: RoleRequestView): string {
	return card.device?.label ?? card.deviceName;
}

/** The device's role now: the live device's, else the one it had when asked. */
export function currentRole(card: RoleRequestView): Role | null {
	return card.device ? card.device.role : card.fromRole;
}

/** The role the device falls back to if this is approved now with an end date. */
export function fallbackRole(card: RoleRequestView): Role | null {
	return card.device ? fallbackAfterApproval(card.device) : card.fromRole;
}

/**
 * "Adds file-server: file shares.", then what the asked role takes away as
 * its own sentence, since ";" already separates the items of each list.
 */
export function gainText(
	from: Role | null,
	to: Role,
	hostNames: HostNames,
): string {
	const { adds, removes } = compareRoles(from ?? "guest", to, hostNames);
	const sentences: string[] = [];
	if (adds.length > 0) sentences.push(`Adds ${destinationList(adds)}.`);
	if (removes.length > 0) sentences.push(`Loses ${destinationList(removes)}.`);
	return sentences.length > 0
		? sentences.join(" ")
		: "Reaches nothing more than it does now.";
}

/**
 * What happens to the device's role over time if the admin approves with
 * `role` until `endsAt` (role.end-date, role.hand-change-cancels-end).
 */
export function fallbackSentence(
	card: RoleRequestView,
	role: Role,
	endsAt: string | null,
	timeZone: string,
): string {
	const device = cardDevice(card);
	const fallback = fallbackRole(card) ?? "guest";
	const current = card.device?.roleEndsAt ?? null;
	const replaces =
		current === null
			? ""
			: ` Its current end date, ${formatEndDate(current, timeZone)}, no longer applies.`;
	if (endsAt === null)
		return `No end date: ${device} keeps ${role} until an admin changes it.${replaces}`;
	return `${device} goes back to ${fallback} on ${formatEndDate(endsAt, timeZone)}.${replaces}`;
}

/** The would-block counts the asked role would allow, as one line each (mock D). */
export function wouldBlockLines(
	card: AdminRequestCard,
	hostNames: HostNames,
): string[] {
	const from = currentRole(card) ?? "guest";
	return card.wouldBlockAllowed.map((w) => {
		const name = hostNames[w.dst];
		const n = w.count === 1 ? "1 connection" : `${w.count} connections`;
		return `Its ${from} role would block ${n} to ${w.dst} ${w.port}${name ? ` (${name})` : ""} in ${siteLabel(w.site)}; ${card.role} allows them.`;
	});
}
