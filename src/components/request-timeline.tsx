import { Button, cn } from "@viktorbarzin/ui";
import { StatusBadge } from "#/components/status-badge";
import type { RequestStatus, RoleRequestView } from "#/lib/registry";
import { formatEndDate, formatWhen, useTimeZone } from "#/lib/time-zone";
import { RoleBadge } from "./role-badge";

/** "until 4 Jan" or "with no end date". */
export function endText(endsAt: string | null, timeZone: string): string {
	return endsAt === null
		? "with no end date"
		: `until ${formatEndDate(endsAt, timeZone)}`;
}

const STATUS: Record<
	RequestStatus,
	{ label: string; tone: "warning" | "success" | "danger" | "muted" }
> = {
	open: { label: "Waiting", tone: "warning" },
	approved: { label: "Approved", tone: "success" },
	refused: { label: "Refused", tone: "danger" },
	replaced: { label: "Replaced", tone: "muted" },
	cancelled: { label: "Cancelled", tone: "muted" },
};

interface Step {
	title: string;
	detail: string | null;
	quote?: string | null;
	state: "done" | "now" | "later";
}

/** The three steps of a request: asked, waiting, decided. */
export function requestSteps(r: RoleRequestView, timeZone: string): Step[] {
	const asked: Step = {
		title: `Asked ${formatWhen(r.askedAt, timeZone)}`,
		detail: "We emailed the admins.",
		quote: r.reason,
		state: "done",
	};
	const open = r.status === "open";
	const waiting: Step = {
		title: "Waiting for an admin",
		detail: open ? "An admin approves, changes or refuses it." : null,
		state: open ? "now" : "done",
	};
	const when = r.decidedAt ? `, ${formatWhen(r.decidedAt, timeZone)}` : "";
	let decision: Step;
	switch (r.status) {
		case "open":
			decision = {
				title: "Decision",
				detail: r.requesterHasEmail
					? "We email you either way."
					: "It shows here. Your account has no email address, so no email.",
				state: "later",
			};
			break;
		case "approved":
			decision = {
				title: `Approved: ${r.approvedRole ?? r.role} ${endText(r.approvedEndsAt, timeZone)}`,
				detail: `By ${r.decidedBy ?? "an admin"}${when}`,
				quote: r.note,
				state: "done",
			};
			break;
		case "refused":
			decision = {
				title: "Refused",
				detail: `By ${r.decidedBy ?? "an admin"}${when}. You can ask again.`,
				quote: r.note,
				state: "done",
			};
			break;
		case "replaced":
			decision = {
				title: "Replaced by a newer request",
				detail: r.decidedAt ? formatWhen(r.decidedAt, timeZone) : null,
				state: "done",
			};
			break;
		case "cancelled":
			decision =
				r.decidedBy === "system"
					? {
							title: "Cancelled",
							detail: r.note ? `${r.note}${when}` : null,
							state: "done",
						}
					: {
							title: "Withdrawn",
							detail: r.decidedAt ? formatWhen(r.decidedAt, timeZone) : null,
							state: "done",
						};
			break;
	}
	return [asked, waiting, decision];
}

/**
 * One Role request as a timeline (request.status-visible): the role and end
 * date asked for, then asked, waiting and the decision with its note. An
 * open request can be withdrawn.
 */
export function RequestTimeline({
	request,
	onWithdraw,
}: {
	request: RoleRequestView;
	onWithdraw?: () => void;
}) {
	const timeZone = useTimeZone();
	const status = STATUS[request.status];
	const steps = requestSteps(request, timeZone);
	return (
		<div
			data-testid="request-timeline"
			data-request-id={request.id}
			data-status={request.status}
			className="text-[15px]"
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<RoleBadge role={request.role} />
				<span>
					for <b className="[overflow-wrap:anywhere]">{request.deviceName}</b>{" "}
					{endText(request.endsAt, timeZone)}
				</span>
				<StatusBadge tone={status.tone} className="ml-auto text-xs">
					{status.label}
				</StatusBadge>
			</div>
			<ol className="mt-4">
				{steps.map((step, i) => (
					<li
						key={step.title}
						data-step={step.state}
						className={cn(
							"relative pb-4 pl-8 last:pb-0",
							"before:absolute before:top-1.5 before:left-1.5 before:size-3 before:rounded-full before:border-2",
							step.state === "done" &&
								"before:border-success before:bg-success",
							step.state === "now" &&
								"before:border-success before:bg-card before:shadow-[0_0_0_4px_var(--success-soft)]",
							step.state === "later" && "before:border-border before:bg-card",
							i < steps.length - 1 &&
								"after:absolute after:top-[22px] after:bottom-0.5 after:left-[11px] after:w-0.5",
							i < steps.length - 1 &&
								(step.state === "done"
									? "after:bg-success"
									: "after:bg-border"),
						)}
					>
						<div className="font-semibold">{step.title}</div>
						{step.detail ? (
							<div className="text-sm text-muted-foreground">{step.detail}</div>
						) : null}
						{step.quote ? (
							<blockquote className="mt-1 text-[17px] [overflow-wrap:anywhere]">
								"{step.quote}"
							</blockquote>
						) : null}
					</li>
				))}
			</ol>
			{onWithdraw && request.status === "open" ? (
				<Button
					type="button"
					size="sm"
					variant="outline"
					className="mt-4 max-md:min-h-11"
					onClick={onWithdraw}
				>
					Withdraw
				</Button>
			) : null}
		</div>
	);
}
