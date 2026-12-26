import { describe, expect, test } from "bun:test";

import {
	bearerAuthorized,
	consumerAuthorized,
	siteForRequest,
} from "./router-auth.server";

function withAuth(value: string | null): Request {
	return new Request("http://wifi.invalid/api/router/state", {
		headers: value === null ? {} : { authorization: value },
	});
}

const TOKEN = "router-token-0123456789abcdef";

describe("a bearer token", () => {
	test("the right bearer token passes", () => {
		expect(bearerAuthorized(withAuth(`Bearer ${TOKEN}`), TOKEN)).toBe(true);
	});

	test("a missing, wrong, shorter, longer or non-bearer token fails", () => {
		for (const value of [
			null,
			"",
			"Bearer ",
			"Bearer wrong",
			`Bearer ${TOKEN.slice(0, -1)}`,
			`Bearer ${TOKEN}x`,
			`Basic ${TOKEN}`,
			TOKEN,
		])
			expect(bearerAuthorized(withAuth(value), TOKEN)).toBe(false);
	});

	test("no token is configured: nothing passes", () => {
		expect(bearerAuthorized(withAuth("Bearer "), null)).toBe(false);
		expect(bearerAuthorized(withAuth(`Bearer ${TOKEN}`), null)).toBe(false);
	});
});

describe("the site a router token speaks for", () => {
	const tokens = new Map([
		["legacy-token", "london"],
		["london-token", "london"],
		["sofia-token", "sofia"],
	]);

	test("consumer.cluster-only: each token gives its own site", () => {
		expect(siteForRequest(withAuth("Bearer legacy-token"), tokens)).toBe(
			"london",
		);
		expect(siteForRequest(withAuth("Bearer london-token"), tokens)).toBe(
			"london",
		);
		expect(siteForRequest(withAuth("Bearer sofia-token"), tokens)).toBe(
			"sofia",
		);
	});

	test("consumer.cluster-only: an unknown, missing or malformed token gives no site", () => {
		for (const value of [
			null,
			"Bearer ",
			"Bearer sofia-token2",
			"Bearer sofia-toke",
			"sofia-token",
		])
			expect(siteForRequest(withAuth(value), tokens)).toBeNull();
		expect(siteForRequest(withAuth("Bearer sofia-token"), new Map())).toBe(
			null,
		);
	});
});

describe("a consumer's token", () => {
	test("consumer.cluster-only: each endpoint takes only its own consumer's token", () => {
		const tokens = { phpipam: "ipam-token", clickhouse: "ch-token" };
		const read = (name: "phpipam" | "clickhouse") => tokens[name];
		expect(
			consumerAuthorized(withAuth("Bearer ipam-token"), "phpipam", read),
		).toBe(true);
		expect(
			consumerAuthorized(withAuth("Bearer ch-token"), "phpipam", read),
		).toBe(false);
		expect(
			consumerAuthorized(withAuth("Bearer ch-token"), "clickhouse", read),
		).toBe(true);
		expect(
			consumerAuthorized(withAuth("Bearer ipam-token"), "clickhouse", read),
		).toBe(false);
		expect(
			consumerAuthorized(withAuth("Bearer ipam-token"), "phpipam", () => null),
		).toBe(false);
	});
});
