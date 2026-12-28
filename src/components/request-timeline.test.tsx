import { describe, expect, mock, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";

import type { RoleRequestView } from "#/lib/registry";
import { RequestTimeline, requestSteps } from "./request-timeline";

const OPEN: RoleRequestView = {
	id: 7,
	status: "open",
	deviceId: "00000000-0000-4000-8000-000000000001",
	deviceName: "nina-ipad",
	device: null,
	requesterName: "Nina",
	requesterHasEmail: true,
	newcomer: false,
	fromRole: null,
	role: "storage",
	reason: "Need the school scans",
	endsAt: "2027-01-04T21:59:59.000Z",
	askedAt: "2026-12-27T18:00:00.000Z",
	decidedAt: null,
	decidedBy: null,
	approvedRole: null,
	approvedEndsAt: null,
	note: null,
};

describe("RequestTimeline", () => {
	test("US9.1 request.status-visible: an open request waits for an admin and can be withdrawn", () => {
		const withdraw = mock(() => {});
		const { unmount } = render(
			<RequestTimeline request={OPEN} onWithdraw={withdraw} />,
		);
		const timeline = screen.getByTestId("request-timeline");
		expect(timeline).toHaveTextContent("for nina-ipad until 4 Jan");
		expect(timeline).toHaveTextContent("Waiting for an admin");
		expect(timeline).toHaveTextContent('"Need the school scans"');
		expect(timeline).toHaveTextContent("We email you either way.");
		fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
		expect(withdraw).toHaveBeenCalledTimes(1);
		unmount();
	});

	test("US9.2 request.approve-applies: an approved request shows the role and end date given, and the note", () => {
		const steps = requestSteps(
			{
				...OPEN,
				status: "approved",
				decidedAt: "2026-12-28T08:00:00.000Z",
				decidedBy: "maria",
				approvedRole: "storage",
				approvedEndsAt: null,
				note: "Enjoy",
			},
			"UTC",
		);
		expect(steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
		expect(steps[2]?.title).toBe("Approved: storage with no end date");
		expect(steps[2]?.quote).toBe("Enjoy");
	});

	test("US9.3 request.admin-decides: a refused request shows the note and no withdraw button", () => {
		const { unmount } = render(
			<RequestTimeline
				request={{
					...OPEN,
					status: "refused",
					decidedAt: "2026-12-28T08:00:00.000Z",
					decidedBy: "maria",
					note: "Ask me when you need it",
				}}
				onWithdraw={() => {}}
			/>,
		);
		expect(screen.getByTestId("request-timeline")).toHaveTextContent("Refused");
		expect(screen.getByTestId("request-timeline")).toHaveTextContent(
			'"Ask me when you need it"',
		);
		expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
		unmount();
	});

	test("a requester with no email is told the decision shows here", () => {
		const steps = requestSteps({ ...OPEN, requesterHasEmail: false }, "UTC");
		expect(steps[2]?.detail).toContain("no email");
	});

	test("a request cancelled by a delete says why", () => {
		const steps = requestSteps(
			{
				...OPEN,
				status: "cancelled",
				decidedBy: "system",
				decidedAt: "2026-12-28T08:00:00.000Z",
				note: "the device was deleted",
			},
			"UTC",
		);
		expect(steps[2]?.title).toBe("Cancelled");
		expect(steps[2]?.detail).toContain("the device was deleted");
	});
});
