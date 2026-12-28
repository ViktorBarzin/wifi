import { useId, useState } from "react";

import { Input } from "#/components/ui/input";
import { formatEndDate, useTimeZone } from "#/lib/time-zone";
import { cn } from "#/lib/utils";

export type EndChoice = "none" | "day" | "week" | "month" | "date";

const CHOICES: { value: EndChoice; label: string }[] = [
	{ value: "none", label: "No end" },
	{ value: "day", label: "1 day" },
	{ value: "week", label: "1 week" },
	{ value: "month", label: "1 month" },
	{ value: "date", label: "Pick a date" },
];

const DAY_MS = 24 * 60 * 60 * 1000;
/** The furthest end date a request may carry (366 days, requests.server). */
const MAX_DAYS = 366;

/**
 * A preset end from `now`: 1 day is 24 hours on, 1 week 7 days on, 1 month
 * the same day and time next month (the month's last day when it is
 * shorter: 31 Jan gives 28 or 29 Feb).
 */
export function presetEnd(choice: "day" | "week" | "month", now: Date): Date {
	if (choice === "day") return new Date(now.getTime() + DAY_MS);
	if (choice === "week") return new Date(now.getTime() + 7 * DAY_MS);
	const d = new Date(now);
	const day = d.getDate();
	d.setDate(1);
	d.setMonth(d.getMonth() + 1);
	const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
	d.setDate(Math.min(day, last));
	return d;
}

/** 23:59:59 local time on a `YYYY-MM-DD` day; null for anything else. */
export function endOfLocalDay(ymd: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
	if (!m) return null;
	const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
	return d.getDate() === Number(m[3]) ? d : null;
}

/** `YYYY-MM-DD` of a time in local time, for a date input. */
export function localYmd(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * How long a role lasts: no end, 1 day, 1 week, 1 month or a picked day
 * (role.end-date). `value` is the end as an ISO time, null for no end.
 * "Pick a date" with no day yet also leaves `value` null, so
 * `onDateMissing(true)` tells the form to hold its submit until a day is
 * picked. `fallbackNote` off drops the generic "goes back" sentence where the
 * form says the specific one.
 */
export function EndDatePicker({
	value,
	onChange,
	onDateMissing,
	fallbackNote = true,
	label = "How long",
}: {
	value: string | null;
	onChange: (iso: string | null) => void;
	onDateMissing?: (missing: boolean) => void;
	fallbackNote?: boolean;
	label?: string;
}) {
	const [choice, setChoice] = useState<EndChoice>(
		value === null ? "none" : "date",
	);
	// A value cleared from outside reads as "No end", unless a day is being picked.
	const shown: EndChoice =
		value === null && choice !== "date" ? "none" : choice;
	const dateId = useId();
	const timeZone = useTimeZone();
	const now = new Date();
	const pickDay = (day: Date | null) => {
		onChange(day ? day.toISOString() : null);
		onDateMissing?.(day === null);
	};
	const pick = (next: EndChoice) => {
		setChoice(next);
		if (next === "date")
			pickDay(value === null ? null : endOfLocalDay(localYmd(new Date(value))));
		else {
			onDateMissing?.(false);
			onChange(
				next === "none" ? null : presetEnd(next, new Date()).toISOString(),
			);
		}
	};
	return (
		<fieldset data-testid="end-date-picker">
			<legend className="mb-2.5 text-[17px] font-bold">{label}</legend>
			<div className="flex flex-wrap gap-2">
				{CHOICES.map((c) => (
					<label key={c.value} className="cursor-pointer">
						<input
							type="radio"
							name={`${dateId}-end`}
							value={c.value}
							checked={shown === c.value}
							onChange={() => pick(c.value)}
							className="peer sr-only"
						/>
						<span
							className={cn(
								"inline-flex min-h-11 items-center rounded-full border border-input bg-card px-4 text-[15px] font-semibold transition-colors",
								"peer-checked:border-foreground peer-checked:bg-foreground peer-checked:text-background",
								"peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring",
							)}
						>
							{c.label}
						</span>
					</label>
				))}
			</div>
			{shown === "date" ? (
				<label
					htmlFor={dateId}
					className="mt-3 flex flex-col gap-1.5 text-[15px] font-semibold"
				>
					Last day
					<Input
						id={dateId}
						type="date"
						className="w-auto max-w-56"
						min={localYmd(now)}
						max={localYmd(new Date(now.getTime() + (MAX_DAYS - 1) * DAY_MS))}
						value={value === null ? "" : localYmd(new Date(value))}
						onChange={(event) => pickDay(endOfLocalDay(event.target.value))}
					/>
				</label>
			) : null}
			{value !== null ? (
				<p
					data-testid="end-date"
					className="mt-2 text-sm text-muted-foreground"
				>
					Ends {formatEndDate(value, timeZone)}.
					{fallbackNote
						? " Then it goes back to the role it had before."
						: null}
				</p>
			) : null}
		</fieldset>
	);
}
