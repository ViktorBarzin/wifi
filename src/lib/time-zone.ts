/**
 * Times and dates in the viewer's own time zone. The server renders in UTC
 * and says so; the browser then re-renders in its own zone, so hydration
 * matches and the person reads their local time. Pure apart from the hook,
 * so the e2e tests reuse the formatters.
 */
import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const serverZone = () => "UTC";

/**
 * The viewer's IANA time zone: "UTC" during the server render and hydration,
 * then the browser's own zone, so the first client render matches the HTML.
 */
export function useTimeZone(): string {
	return useSyncExternalStore(subscribe, browserZone, serverZone);
}

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

interface ZonedParts {
	year: string;
	month: string;
	day: string;
	hour: string;
	minute: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A time's calendar fields in `timeZone`; months are mapped here, as en-GB writes "Sept". */
function zonedParts(date: Date, timeZone: string): ZonedParts {
	let format = formatters.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		formatters.set(timeZone, format);
	}
	const parts = format.formatToParts(date);
	const get = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((p) => p.type === type)?.value ?? "";
	return {
		year: get("year"),
		month: MONTHS[Number(get("month")) - 1] ?? "",
		// en-GB pads the day when the hour is 2-digit: "02 Sep".
		day: String(Number(get("day"))),
		hour: get("hour"),
		minute: get("minute"),
	};
}

/**
 * `28 Dec, 16:05`: when something happened, in `timeZone`. In UTC (the
 * server render) it ends in " UTC", so that brief text is not mistaken for
 * local time.
 */
export function formatWhen(iso: string, timeZone: string): string {
	const p = zonedParts(new Date(iso), timeZone);
	const when = `${p.day} ${p.month}, ${p.hour}:${p.minute}`;
	return timeZone === "UTC" ? `${when} UTC` : when;
}

/**
 * `3 Jan`, or `3 Jan 2027` when that is not the current year in `timeZone`:
 * an end date as its calendar day in `timeZone`. A picked day ends at 23:59
 * in the picker's zone, so a viewer in that zone sees the day they picked.
 */
export function formatEndDate(
	iso: string,
	timeZone: string,
	now: Date = new Date(),
): string {
	const p = zonedParts(new Date(iso), timeZone);
	const day = `${p.day} ${p.month}`;
	return p.year === zonedParts(now, timeZone).year ? day : `${day} ${p.year}`;
}
