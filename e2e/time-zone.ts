/**
 * The browser's zone in every e2e test. It is not UTC on purpose: the server
 * renders times in UTC and the browser switches them to its own zone after
 * hydration, and only a non-UTC browser shows that switch working. Sofia is
 * two or three hours east of UTC, so an end date near midnight UTC lands on
 * the next local day here.
 */
export const E2E_TIME_ZONE = "Europe/Sofia";
