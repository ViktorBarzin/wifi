import { describe, expect, test } from "bun:test";

import { portUrl } from "./ports";

describe("portUrl", () => {
	test("ports.show-admin: a web port links to its scheme, address and port", () => {
		expect(portUrl("http", "192.168.8.131", 8080)).toBe(
			"http://192.168.8.131:8080/",
		);
		expect(portUrl("https", "192.168.1.20", 8443)).toBe(
			"https://192.168.1.20:8443/",
		);
	});

	test("ports.show-admin: the scheme's default port is left out", () => {
		expect(portUrl("http", "192.168.8.131", 80)).toBe("http://192.168.8.131/");
		expect(portUrl("https", "192.168.8.131", 443)).toBe(
			"https://192.168.8.131/",
		);
		expect(portUrl("http", "192.168.8.131", 443)).toBe(
			"http://192.168.8.131:443/",
		);
		expect(portUrl("https", "192.168.8.131", 80)).toBe(
			"https://192.168.8.131:80/",
		);
	});
});
