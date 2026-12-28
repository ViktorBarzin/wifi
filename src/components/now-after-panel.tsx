import { cn } from "@viktorbarzin/ui";
import type { ReactNode } from "react";
import {
	compareRoles,
	type Destination,
	describeRole,
	type HostNames,
	type RoleOrGuest,
} from "#/lib/access";
import { formatEndDate, useTimeZone } from "#/lib/time-zone";
import { RoleBadge } from "./role-badge";
import { DestinationLine } from "./role-reach-list";

const key = (d: Destination) => `${d.dst} ${d.proto} ${d.ports}`;

/**
 * "Keeps storage until an admin changes it." or "Goes back to guest on 4 Jan."
 * `backTo` is the role it falls back to (fallbackAfterApproval), which is not
 * the current role when that one is temporary.
 */
export function afterText(
	backTo: RoleOrGuest,
	to: RoleOrGuest,
	endsAt: string | null,
	timeZone: string,
): string {
	return endsAt === null
		? `Keeps ${to} until an admin changes it.`
		: `Goes back to ${backTo} on ${formatEndDate(endsAt, timeZone)}.`;
}

/**
 * What changes on a device if it moves from one role to another
 * (access.role-compare): now and after side by side, what the new role adds
 * marked with a plus, what it loses struck through, and when it ends.
 */
export function NowAfterPanel({
	deviceLabel,
	from,
	fallbackNote,
	to,
	backTo,
	endsAt,
	hostNames,
}: {
	deviceLabel: string;
	from: RoleOrGuest;
	fallbackNote?: ReactNode;
	to: RoleOrGuest | null;
	/** The role the device goes back to when `endsAt` passes. */
	backTo: RoleOrGuest;
	endsAt: string | null;
	hostNames: HostNames;
}) {
	const timeZone = useTimeZone();
	const change = to === null ? null : compareRoles(from, to, hostNames);
	const added = new Set(change?.adds.map(key));
	const removed = new Set(change?.removes.map(key));
	const now = describeRole(from, hostNames).adds;
	const after = to === null ? [] : describeRole(to, hostNames).adds;
	const column = "min-w-0 rounded-lg bg-muted p-3.5";
	return (
		<section data-testid="now-after" className="text-[15px]">
			<h2 className="text-xl font-bold [overflow-wrap:anywhere]">
				What changes on {deviceLabel}
			</h2>
			<div className="mt-3 grid grid-cols-2 gap-3">
				<div className={column} data-testid="now">
					<div className="mb-1.5 text-sm text-muted-foreground">Now</div>
					<RoleBadge role={from} />
					{fallbackNote ? (
						<div className="mt-1.5 text-xs text-muted-foreground">
							{fallbackNote}
						</div>
					) : null}
					<ul className="mt-2 text-sm">
						<li className="py-1.5">The basics</li>
						{now.map((d) => (
							<DestinationLine
								key={key(d)}
								d={d}
								className={cn(
									removed.has(key(d)) &&
										"text-destructive line-through decoration-destructive/70",
								)}
							/>
						))}
					</ul>
				</div>
				<div className={column} data-testid="after">
					<div className="mb-1.5 text-sm text-muted-foreground">
						{to === null ? "With a new role" : `With ${to}`}
					</div>
					{to === null ? (
						<span className="text-sm text-muted-foreground">Pick a role</span>
					) : (
						<>
							<RoleBadge role={to} />
							<ul className="mt-2 text-sm">
								<li className="py-1.5">The basics</li>
								{after.map((d) => (
									<DestinationLine
										key={key(d)}
										d={d}
										mark={added.has(key(d)) ? "plus" : undefined}
										className={cn(
											added.has(key(d)) && "font-bold text-success",
										)}
									/>
								))}
								{change && change.adds.length === 0 ? (
									<li className="py-1.5 text-muted-foreground">
										Nothing more today
									</li>
								) : null}
							</ul>
						</>
					)}
				</div>
			</div>
			{to !== null ? (
				<p data-testid="after-text" className="mt-3">
					{afterText(backTo, to, endsAt, timeZone)}
				</p>
			) : null}
		</section>
	);
}
