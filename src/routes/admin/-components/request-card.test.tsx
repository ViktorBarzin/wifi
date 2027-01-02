import {
	afterEach,
	describe,
	expect,
	mock,
	setSystemTime,
	test,
} from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";

import { endOfLocalDay } from "#/components/end-date-picker";
import { card, THIS_YEAR } from "./fixtures.test-util";
import { DecidedRequest, RequestCard } from "./request-card";

const NAMES = { "192.168.1.13": "file-server" };

function renderCard(over = {}) {
	const onApprove = mock(() => {});
	const onRefuse = mock(() => {});
	render(
		<RequestCard
			card={card(over)}
			hostNames={NAMES}
			onApprove={onApprove}
			onRefuse={onRefuse}
			busy={false}
			error={null}
		/>,
	);
	return { onApprove, onRefuse };
}

/** A time before the fixture's asked end date, 4 Jan this year. */
const BEFORE_END = new Date(`${THIS_YEAR}-01-01T12:00:00Z`);

afterEach(() => {
	setSystemTime();
});

describe("RequestCard", () => {
	test("US9.1 request.email-admins: the card says who asked for what, why and until when, at the id the admin email links to", () => {
		renderCard();
		const article = screen.getByTestId("request-card");
		expect(article.id).toBe("request-7");
		expect(article).toHaveTextContent("Nina asked for storage on nina-ipad");
		expect(article).toHaveTextContent("Need the school scans on the drive");
		expect(screen.getByTestId("asked-end")).toHaveTextContent("until 4 Jan");
		expect(screen.getByTestId("request-gain")).toHaveTextContent(
			"Adds file-server: file shares.",
		);
		expect(screen.getByTestId("fallback")).toHaveTextContent(
			"nina-ipad goes back to guest on 4 Jan.",
		);
	});

	test("US9.2 request.admin-decides: Approve as asked sends the asked role and end date", () => {
		setSystemTime(BEFORE_END);
		const { onApprove } = renderCard();
		expect(screen.queryByTestId("asked-end-passed")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Approve as asked" }));
		expect(onApprove).toHaveBeenCalledWith({
			role: "storage",
			endsAt: `${THIS_YEAR}-01-04T21:59:59.000Z`,
			note: null,
		});
	});

	test("request.admin-decides: when the asked end date has passed, Approve as asked is off and the card points to Change, then approve", () => {
		setSystemTime(new Date(`${THIS_YEAR}-01-05T12:00:00Z`));
		const { onApprove } = renderCard();
		const asIs = screen.getByRole("button", { name: "Approve as asked" });
		expect(asIs).toBeDisabled();
		expect(screen.getByTestId("asked-end-passed")).toHaveTextContent(
			"The asked end date has passed. Use Change, then approve to pick another.",
		);
		fireEvent.click(asIs);
		expect(onApprove).not.toHaveBeenCalled();
	});

	test("role.end-date: in Change, then approve, Pick a date holds the approval until a day is picked, and only the device's own fallback sentence shows", () => {
		setSystemTime(BEFORE_END);
		const { onApprove } = renderCard();
		fireEvent.click(
			screen.getByRole("button", { name: "Change, then approve" }),
		);
		expect(screen.getByTestId("end-date")).toHaveTextContent("Ends 4 Jan.");
		expect(screen.getByTestId("end-date")).not.toHaveTextContent(
			"goes back to the role it had before",
		);
		const approve = screen.getByRole("button", {
			name: "Approve with changes",
		});
		fireEvent.click(screen.getByRole("radio", { name: "No end" }));
		fireEvent.click(screen.getByRole("radio", { name: "Pick a date" }));
		expect(approve).toBeDisabled();
		const day = `${THIS_YEAR}-01-10`;
		fireEvent.change(screen.getByLabelText("Last day"), {
			target: { value: day },
		});
		expect(approve).toBeEnabled();
		fireEvent.click(approve);
		expect(onApprove).toHaveBeenCalledWith({
			role: "storage",
			endsAt: endOfLocalDay(day)?.toISOString() ?? null,
			note: null,
		});
	});

	test("US9.2 request.admin-decides: Change, then approve sends another role, no end date and a note", () => {
		const { onApprove } = renderCard();
		fireEvent.click(
			screen.getByRole("button", { name: "Change, then approve" }),
		);
		fireEvent.change(screen.getByLabelText("Role to approve"), {
			target: { value: "media" },
		});
		expect(screen.getByTestId("changed-gain")).toHaveTextContent(
			"Reaches nothing more than it does now.",
		);
		fireEvent.click(screen.getByRole("radio", { name: "No end" }));
		fireEvent.change(screen.getByLabelText(/Note to Nina/), {
			target: { value: "  The TV only  " },
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Approve with changes" }),
		);
		expect(onApprove).toHaveBeenCalledWith({
			role: "media",
			endsAt: null,
			note: "The TV only",
		});
	});

	test("US9.3 request.admin-decides: Refuse sends the note, and says the device keeps its role", () => {
		const { onRefuse, onApprove } = renderCard();
		fireEvent.click(screen.getByRole("button", { name: "Refuse" }));
		expect(screen.getByTestId("request-card")).toHaveTextContent(
			"nina-ipad keeps guest. Nina may ask again.",
		);
		fireEvent.change(screen.getByLabelText(/Note to Nina/), {
			target: { value: "Ask me when you need it" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Refuse request" }));
		expect(onRefuse).toHaveBeenCalledWith("Ask me when you need it");
		expect(onApprove).not.toHaveBeenCalled();
	});

	test("US9.7 request.newcomer-admitted: a newcomer's card says approving also lets them in", () => {
		renderCard({ newcomer: true, requesterName: "Teo" });
		expect(screen.getByTestId("newcomer")).toHaveTextContent("Newcomer");
		expect(screen.getByTestId("newcomer-note")).toHaveTextContent(
			"Approving also lets Teo in.",
		);
	});

	test("request.email-requester: a requester with no email address is flagged on the card", () => {
		renderCard({ requesterHasEmail: false });
		expect(screen.getByTestId("request-card")).toHaveTextContent(
			"Nina has no email address here, so no email goes out when you decide.",
		);
	});

	test("an admin role asked for is called out as reaching everything", () => {
		renderCard({ role: "admin", endsAt: null });
		expect(screen.getByTestId("request-card")).toHaveTextContent(
			"admin reaches every network and port, at every house and on the tailnet.",
		);
	});
});

describe("DecidedRequest", () => {
	test("US9.2 request.approve-applies: an approval changed from the request says what was given", () => {
		render(
			<ul>
				<DecidedRequest
					request={card({
						status: "approved",
						decidedAt: "2026-12-28T08:00:00.000Z",
						decidedBy: "maria",
						approvedRole: "storage",
						approvedEndsAt: `${THIS_YEAR}-12-30T21:59:59.000Z`,
					})}
				/>
			</ul>,
		);
		const item = screen.getByTestId("decided-request");
		expect(item).toHaveTextContent("Approved");
		expect(item).toHaveTextContent("by maria");
		expect(item).toHaveTextContent(
			"Approved as storage until 30 Dec, changed from the request.",
		);
	});

	test("US9.3 request.admin-decides: a refusal shows its note", () => {
		render(
			<ul>
				<DecidedRequest
					request={card({
						status: "refused",
						decidedAt: "2026-12-28T08:00:00.000Z",
						decidedBy: "maria",
						note: "Ask me when you need it",
					})}
				/>
			</ul>,
		);
		expect(screen.getByTestId("decided-request")).toHaveTextContent("Refused");
		expect(screen.getByTestId("decided-request")).toHaveTextContent(
			"Ask me when you need it",
		);
	});
});
