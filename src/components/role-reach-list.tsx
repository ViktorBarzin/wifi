import { cn } from "@viktorbarzin/ui";
import { Icon } from "#/components/icon";
import {
	addsNothing,
	type Destination,
	describeRole,
	type HostNames,
	type RoleOrGuest,
} from "#/lib/access";

/** "file-server: file shares": who, then what for. */
export function destinationLabel(d: Destination): string {
	return d.what ? `${d.name}: ${d.what}` : d.name;
}

/**
 * Several destinations as one list in words: "a: x; b: y, z; and c: w".
 * Labels hold commas of their own, so the list splits on semicolons.
 */
export function destinationList(ds: readonly Destination[]): string {
	const labels = ds.map(destinationLabel);
	const last = labels.pop();
	return labels.length === 0
		? (last ?? "")
		: `${labels.join("; ")}; and ${last}`;
}

/** One thing a role reaches: its name in words, address and port as detail. */
export function DestinationLine({
	d,
	mark,
	className,
}: {
	d: Destination;
	mark?: "check" | "plus" | "minus";
	className?: string;
}) {
	return (
		<li
			data-testid="destination"
			data-dst={d.dst}
			className={cn("flex items-start gap-2.5 py-1.5", className)}
		>
			{mark ? (
				<Icon
					name={mark}
					size={18}
					className={cn(
						"mt-0.5",
						mark === "minus" ? "text-destructive" : "text-success",
					)}
				/>
			) : null}
			<span className="min-w-0">
				<span className="font-semibold">{destinationLabel(d)}</span>{" "}
				<code className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
					{d.detail}
				</code>
			</span>
		</li>
	);
}

/**
 * What a role reaches by name (access.role-reaches-by-name): what it adds
 * beyond the basics, and the basics too when asked. A role that adds
 * nothing says so.
 */
export function RoleReachList({
	role,
	hostNames,
	showBasics = false,
}: {
	role: RoleOrGuest;
	hostNames: HostNames;
	showBasics?: boolean;
}) {
	const { basics, adds } = describeRole(role, hostNames);
	return (
		<div data-testid="role-reach" data-role={role} className="text-[15px]">
			{showBasics ? (
				<>
					<p className="text-sm font-bold text-muted-foreground">
						The basics, every device
					</p>
					<ul>
						{basics.map((d) => (
							<DestinationLine key={d.dst + d.ports} d={d} mark="check" />
						))}
					</ul>
				</>
			) : null}
			{addsNothing(role) ? (
				<p
					data-testid="adds-nothing"
					className={cn("text-muted-foreground", showBasics && "mt-2")}
				>
					{role === "guest"
						? "The basics only"
						: "Nothing beyond the basics today"}
				</p>
			) : (
				<>
					{showBasics ? (
						<p className="mt-2 text-sm font-bold text-muted-foreground">
							{role} adds
						</p>
					) : null}
					<ul>
						{adds.map((d) => (
							<DestinationLine
								key={d.dst + d.ports}
								d={d}
								mark={showBasics ? "plus" : undefined}
							/>
						))}
					</ul>
				</>
			)}
		</div>
	);
}
