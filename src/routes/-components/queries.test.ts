import { describe, expect, test } from "bun:test";

import { app } from "#/app.config";
import type { NavState } from "#/server/access.functions";

import { pollMs } from "./queries";

const nav = (over: Partial<NavState>): NavState => ({
	signedIn: true,
	username: "teo",
	member: true,
	admin: false,
	waiting: false,
	realtime: true,
	signInUrl: "/sign-in",
	signOutUrl: "/sign-out",
	openRequests: null,
	...over,
});

describe("pollMs", () => {
	test("a member with realtime on relies on the stream", () => {
		expect(pollMs(nav({}))).toBe(false);
	});
	test("a newcomer polls even with realtime on: the stream refuses them", () => {
		expect(pollMs(nav({ member: false, waiting: true }))).toBe(app.pollMs);
	});
	test("realtime off: everyone polls", () => {
		expect(pollMs(nav({ realtime: false }))).toBe(app.pollMs);
	});
});
