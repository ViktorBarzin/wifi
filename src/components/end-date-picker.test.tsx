import { describe, expect, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";

import {
	EndDatePicker,
	endOfLocalDay,
	localYmd,
	presetEnd,
} from "./end-date-picker";

describe("end date presets", () => {
	const now = new Date(2026, 11, 28, 14, 30, 0);

	test("US9.1 request.one-role-one-device: 1 day is 24 hours on, 1 week 7 days on", () => {
		expect(presetEnd("day", now).getTime() - now.getTime()).toBe(86_400_000);
		expect(presetEnd("week", now).getTime() - now.getTime()).toBe(
			7 * 86_400_000,
		);
	});

	test("US9.1 request.one-role-one-device: 1 month is the same day next month, clamped to its last day", () => {
		const m = presetEnd("month", now);
		expect([m.getFullYear(), m.getMonth(), m.getDate(), m.getHours()]).toEqual([
			2027, 0, 28, 14,
		]);
		const jan31 = presetEnd("month", new Date(2027, 0, 31, 9));
		expect([jan31.getMonth(), jan31.getDate()]).toEqual([1, 28]);
		const leap = presetEnd("month", new Date(2028, 0, 31, 9));
		expect([leap.getMonth(), leap.getDate()]).toEqual([1, 29]);
	});

	test("US9.1 request.one-role-one-device: a picked date ends at 23:59:59 local that day", () => {
		const d = endOfLocalDay("2027-01-03") as Date;
		expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2027, 0, 3]);
		expect([d.getHours(), d.getMinutes(), d.getSeconds()]).toEqual([
			23, 59, 59,
		]);
		expect(endOfLocalDay("2027-02-30")).toBeNull();
		expect(endOfLocalDay("")).toBeNull();
		expect(localYmd(d)).toBe("2027-01-03");
	});
});

function Harness({
	onValue,
	onDateMissing,
}: {
	onValue: (v: string | null) => void;
	onDateMissing?: (missing: boolean) => void;
}) {
	const [value, setValue] = useState<string | null>(null);
	return (
		<EndDatePicker
			value={value}
			onChange={(v) => {
				setValue(v);
				onValue(v);
			}}
			onDateMissing={onDateMissing}
		/>
	);
}

describe("EndDatePicker", () => {
	test("US9.1 request.one-role-one-device: a preset sets the end, No end clears it", () => {
		const seen: (string | null)[] = [];
		const { unmount } = render(<Harness onValue={(v) => seen.push(v)} />);
		const before = Date.now();
		fireEvent.click(screen.getByRole("radio", { name: "1 week" }));
		const week = seen.at(-1) as string;
		expect(new Date(week).getTime() - before).toBeGreaterThanOrEqual(
			7 * 86_400_000 - 1000,
		);
		expect(new Date(week).getTime() - before).toBeLessThan(
			7 * 86_400_000 + 5000,
		);
		expect(screen.getByTestId("end-date")).toHaveTextContent("Ends");
		fireEvent.click(screen.getByRole("radio", { name: "No end" }));
		expect(seen.at(-1)).toBeNull();
		expect(screen.queryByTestId("end-date")).toBeNull();
		unmount();
	});

	test("US9.1 request.one-role-one-device: Pick a date shows a day field whose day ends at 23:59:59 local", () => {
		const seen: (string | null)[] = [];
		const { unmount } = render(<Harness onValue={(v) => seen.push(v)} />);
		fireEvent.click(screen.getByRole("radio", { name: "Pick a date" }));
		const field = screen.getByLabelText("Last day") as HTMLInputElement;
		const day = localYmd(new Date(Date.now() + 3 * 86_400_000));
		fireEvent.change(field, { target: { value: day } });
		const end = new Date(seen.at(-1) as string);
		expect(localYmd(end)).toBe(day);
		expect([end.getHours(), end.getMinutes(), end.getSeconds()]).toEqual([
			23, 59, 59,
		]);
		unmount();
	});

	test("role.end-date: Pick a date with no day yet reports the date missing until a day is picked, so the form cannot send it as no end", () => {
		const missing: boolean[] = [];
		const { unmount } = render(
			<Harness onValue={() => {}} onDateMissing={(m) => missing.push(m)} />,
		);
		fireEvent.click(screen.getByRole("radio", { name: "Pick a date" }));
		expect(missing.at(-1)).toBe(true);
		const field = screen.getByLabelText("Last day") as HTMLInputElement;
		fireEvent.change(field, {
			target: { value: localYmd(new Date(Date.now() + 3 * 86_400_000)) },
		});
		expect(missing.at(-1)).toBe(false);
		fireEvent.change(field, { target: { value: "" } });
		expect(missing.at(-1)).toBe(true);
		fireEvent.click(screen.getByRole("radio", { name: "No end" }));
		expect(missing.at(-1)).toBe(false);
		unmount();
	});
});
