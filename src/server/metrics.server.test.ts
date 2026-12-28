/**
 * The app's metrics that alerts read before anything has happened.
 * RoleRequestMailFailing (stacks/monitoring alert_rules) takes increase() of
 * wifi_mail_total, which needs the series at 0 before the first failure, or
 * that failure never shows.
 */
import { expect, test } from "bun:test";

import { wifiMetrics } from "./metrics.server";

test("wifi_mail_total has every kind and outcome from the start", async () => {
	const { values } = await wifiMetrics().mail.get();
	const series = values.map((v) => `${v.labels.kind}/${v.labels.outcome}`);
	for (const kind of ["request_made", "request_decided"])
		for (const outcome of ["sent", "failed", "skipped"])
			expect(series).toContain(`${kind}/${outcome}`);
});
