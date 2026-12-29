import { Button, cn, Textarea } from "@viktorbarzin/ui";
import { type ReactNode, useId, useState } from "react";
import { EndDatePicker } from "#/components/end-date-picker";
import { Icon } from "#/components/icon";
import { NativeSelect } from "#/components/native-select";
import { ErrorText } from "#/components/registry";
import { RoleBadge } from "#/components/role-badge";
import { StatusBadge } from "#/components/status-badge";
import type { HostNames } from "#/lib/access";
import {
	type AdminRequestCard,
	REQUEST_TEXT_MAX,
	type RoleRequestView,
} from "#/lib/registry";
import { isRole, ROLES, type Role } from "#/lib/roles";
import { formatEndDate, formatWhen, useTimeZone } from "#/lib/time-zone";
import {
	cardDevice,
	currentRole,
	endText,
	fallbackSentence,
	gainText,
	wouldBlockLines,
} from "./request-text";

export interface ApproveInput {
	role: Role;
	endsAt: string | null;
	note: string | null;
}

function Avatar({ name }: { name: string }) {
	return (
		<span
			aria-hidden="true"
			className="grid size-9 shrink-0 place-items-center rounded-full bg-muted font-bold text-foreground"
		>
			{name.slice(0, 1).toUpperCase()}
		</span>
	);
}

function Notice({
	tone = "plain",
	children,
	testId,
}: {
	tone?: "plain" | "warn";
	children: ReactNode;
	testId?: string;
}) {
	return (
		<p
			data-testid={testId}
			className={cn(
				"mt-3 rounded-lg px-3.5 py-2.5 text-[15px]",
				tone === "warn"
					? "border border-warning/30 bg-warning-soft text-warning"
					: "bg-muted text-foreground",
			)}
		>
			{children}
		</p>
	);
}

function trimmed(text: string): string | null {
	const t = text.trim();
	return t === "" ? null : t;
}

/**
 * One open Role request as an admin decides it (request.admin-decides): who
 * asked for which role on which device, what that adds, what its current
 * role would block that the asked role allows, when it falls back, and three
 * ways to decide: as asked, changed, or refused with a note. Its element id
 * is `request-<id>`, the admin email's link target.
 */
export function RequestCard({
	card,
	hostNames,
	onApprove,
	onRefuse,
	busy,
	error,
}: {
	card: AdminRequestCard;
	hostNames: HostNames;
	onApprove: (input: ApproveInput) => void;
	onRefuse: (note: string | null) => void;
	busy: boolean;
	error: Error | null;
}) {
	const timeZone = useTimeZone();
	const [panel, setPanel] = useState<"change" | "refuse" | null>(null);
	const [role, setRole] = useState<Role>(card.role);
	const [endsAt, setEndsAt] = useState<string | null>(card.endsAt);
	const [dateMissing, setDateMissing] = useState(false);
	const [note, setNote] = useState("");
	// The server refuses an end date in the past, so the asked one may be stale.
	const askedEndPassed =
		card.endsAt !== null && new Date(card.endsAt).getTime() <= Date.now();
	const ids = useId();
	const device = cardDevice(card);
	const current = currentRole(card);
	const temporary = card.device?.roleEndsAt ?? null;
	const blocked = wouldBlockLines(card, hostNames);
	const toggle = (next: "change" | "refuse") =>
		setPanel((p) => (p === next ? null : next));
	return (
		<article
			id={`request-${card.id}`}
			data-testid="request-card"
			data-request-id={card.id}
			className="min-w-0 scroll-mt-28 rounded-xl border bg-card p-5 shadow-[0_2px_3px_#312f1b05] target:ring-3 target:ring-ring/60 sm:px-6"
		>
			<header className="flex items-start gap-3">
				<Avatar name={card.requesterName} />
				<div className="min-w-0 flex-1">
					<h3 className="text-[17px] leading-snug [overflow-wrap:anywhere]">
						<b>{card.requesterName}</b> asked for <b>{card.role}</b> on{" "}
						<b>{device}</b>
					</h3>
					{card.newcomer ? (
						<StatusBadge
							tone="info"
							className="mt-1 text-xs"
							data-testid="newcomer"
						>
							Newcomer
						</StatusBadge>
					) : null}
				</div>
				<time
					dateTime={card.askedAt}
					className="shrink-0 text-sm text-muted-foreground max-sm:hidden"
				>
					{formatWhen(card.askedAt, timeZone)}
				</time>
			</header>
			<p className="mt-1 text-sm text-muted-foreground sm:hidden">
				Asked {formatWhen(card.askedAt, timeZone)}
			</p>
			{card.reason ? (
				<blockquote
					data-testid="request-reason"
					className="mt-3 border-l-3 border-border pl-3.5 text-[15px] [overflow-wrap:anywhere]"
				>
					{card.reason}
				</blockquote>
			) : null}
			<div
				data-testid="request-change"
				className="mt-3.5 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-lg bg-muted px-3.5 py-3"
			>
				<RoleBadge role={current} />
				{temporary ? (
					<span className="text-sm text-muted-foreground">
						until {formatEndDate(temporary, timeZone)}
					</span>
				) : null}
				<Icon name="arrow" size={16} className="text-muted-foreground" />
				<span className="sr-only">to</span>
				<RoleBadge role={card.role} />
				<span className="text-sm text-muted-foreground" data-testid="asked-end">
					{endText(card.endsAt, timeZone)}
				</span>
				<span className="basis-full text-[15px]" data-testid="request-gain">
					{gainText(current, card.role, hostNames)}
				</span>
			</div>
			{card.role === "admin" ? (
				<Notice tone="warn">
					admin reaches every network and port, at every house and on the
					tailnet.
				</Notice>
			) : null}
			<Notice testId="fallback">
				{fallbackSentence(card, card.role, card.endsAt, timeZone)}
			</Notice>
			{blocked.length > 0 ? (
				<Notice testId="would-block-allowed">
					{blocked.map((line) => (
						<span key={line} className="block">
							{line}
						</span>
					))}
				</Notice>
			) : null}
			{card.newcomer ? (
				<Notice testId="newcomer-note">
					{card.requesterName} is new and not let into the registry yet.
					Approving also lets {card.requesterName} in.
				</Notice>
			) : null}
			{card.requesterHasEmail ? null : (
				<Notice>
					{card.requesterName} has no email address here, so no email goes out
					when you decide.
				</Notice>
			)}
			{askedEndPassed ? (
				<Notice tone="warn" testId="asked-end-passed">
					The asked end date has passed. Use Change, then approve to pick
					another.
				</Notice>
			) : null}
			<div className="mt-4 flex flex-wrap gap-2.5">
				<Button
					className="max-md:min-h-11"
					disabled={busy || askedEndPassed}
					onClick={() =>
						onApprove({ role: card.role, endsAt: card.endsAt, note: null })
					}
				>
					<Icon name="check" />
					Approve as asked
				</Button>
				<Button
					className="max-md:min-h-11"
					variant="outline"
					aria-expanded={panel === "change"}
					aria-controls={`${ids}-change`}
					onClick={() => toggle("change")}
				>
					Change, then approve
				</Button>
				<Button
					variant="ghost"
					className="text-primary max-md:min-h-11"
					aria-expanded={panel === "refuse"}
					aria-controls={`${ids}-refuse`}
					onClick={() => toggle("refuse")}
				>
					Refuse
				</Button>
			</div>
			{panel === "change" ? (
				<form
					id={`${ids}-change`}
					className="mt-4 grid gap-4 rounded-lg border p-4"
					onSubmit={(event) => {
						event.preventDefault();
						onApprove({ role, endsAt, note: trimmed(note) });
					}}
				>
					<label
						htmlFor={`${ids}-role`}
						className="flex flex-col gap-1.5 text-[15px] font-bold"
					>
						Role
						<NativeSelect
							id={`${ids}-role`}
							aria-label="Role to approve"
							className="w-auto max-w-64"
							value={role}
							onChange={(event) => {
								if (isRole(event.target.value)) setRole(event.target.value);
							}}
						>
							{ROLES.map((r) => (
								<option key={r} value={r}>
									{r}
								</option>
							))}
						</NativeSelect>
					</label>
					{role !== card.role ? (
						<p className="text-[15px]" data-testid="changed-gain">
							{gainText(current, role, hostNames)}
						</p>
					) : null}
					<EndDatePicker
						value={endsAt}
						onChange={setEndsAt}
						onDateMissing={setDateMissing}
						fallbackNote={false}
					/>
					<p className="text-[15px] text-muted-foreground">
						{fallbackSentence(card, role, endsAt, timeZone)}
					</p>
					<NoteField
						id={`${ids}-approve-note`}
						who={card.requesterName}
						value={note}
						onChange={setNote}
					/>
					<div>
						<Button
							className="max-md:min-h-11"
							type="submit"
							size="sm"
							disabled={busy || dateMissing}
						>
							Approve with changes
						</Button>
					</div>
				</form>
			) : null}
			{panel === "refuse" ? (
				<form
					id={`${ids}-refuse`}
					className="mt-4 grid gap-4 rounded-lg border p-4"
					onSubmit={(event) => {
						event.preventDefault();
						onRefuse(trimmed(note));
					}}
				>
					<NoteField
						id={`${ids}-refuse-note`}
						who={card.requesterName}
						value={note}
						onChange={setNote}
					/>
					<p className="text-sm text-muted-foreground">
						{device} keeps {current ?? "guest"}. {card.requesterName} may ask
						again.
					</p>
					<div>
						<Button
							className="max-md:min-h-11"
							type="submit"
							size="sm"
							variant="destructive"
							disabled={busy}
						>
							Refuse request
						</Button>
					</div>
				</form>
			) : null}
			<div className="mt-2">
				<ErrorText error={error} />
			</div>
		</article>
	);
}

function NoteField({
	id,
	who,
	value,
	onChange,
}: {
	id: string;
	who: string;
	value: string;
	onChange: (v: string) => void;
}) {
	return (
		<label htmlFor={id} className="flex flex-col gap-1.5 text-[15px] font-bold">
			<span>
				Note to {who}{" "}
				<span className="font-normal text-muted-foreground">optional</span>
			</span>
			<Textarea
				id={id}
				maxLength={REQUEST_TEXT_MAX}
				placeholder="Why, or what to do instead"
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</label>
	);
}

/** "with no end date" or "until 4 Jan", after a role. */
function approvedEnd(endsAt: string | null, timeZone: string): string {
	return endsAt === null ? "with no end date" : endText(endsAt, timeZone);
}

const STATUS: Record<
	Exclude<RoleRequestView["status"], "open">,
	{ label: string; tone: "success" | "danger" | "muted" }
> = {
	approved: { label: "Approved", tone: "success" },
	refused: { label: "Refused", tone: "danger" },
	cancelled: { label: "Cancelled", tone: "muted" },
	replaced: { label: "Replaced", tone: "muted" },
};

/** One decided request in "Recent decisions": the outcome, what was asked and what was given, and the note. */
export function DecidedRequest({ request }: { request: RoleRequestView }) {
	const timeZone = useTimeZone();
	if (request.status === "open") return null;
	const status = STATUS[request.status];
	const changed =
		request.status === "approved" &&
		(request.approvedRole !== request.role ||
			request.approvedEndsAt !== request.endsAt);
	return (
		<li
			data-testid="decided-request"
			data-request-id={request.id}
			data-status={request.status}
			className="border-t py-3.5 first:border-t-0 first:pt-0 last:pb-0"
		>
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge tone={status.tone} className="text-xs">
					{status.label}
				</StatusBadge>
				{request.decidedAt ? (
					<span className="text-sm text-muted-foreground">
						{formatWhen(request.decidedAt, timeZone)}
						{request.decidedBy && request.decidedBy !== "system"
							? `, by ${request.decidedBy}`
							: ""}
					</span>
				) : null}
			</div>
			<p className="mt-1.5 text-[15px] [overflow-wrap:anywhere]">
				<b>{request.role}</b> for {cardDevice(request)}, asked by{" "}
				{request.requesterName}
			</p>
			{request.status === "approved" ? (
				<p className="text-sm text-muted-foreground">
					{changed
						? `Approved as ${request.approvedRole ?? request.role} ${approvedEnd(request.approvedEndsAt, timeZone)}, changed from the request.`
						: `Approved ${approvedEnd(request.approvedEndsAt, timeZone)}.`}
				</p>
			) : null}
			{request.note ? (
				<blockquote className="mt-2 border-l-3 border-border pl-3 text-sm [overflow-wrap:anywhere]">
					{request.note}
				</blockquote>
			) : null}
		</li>
	);
}
