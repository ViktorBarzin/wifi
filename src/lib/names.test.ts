import { describe, expect, test } from "bun:test";

import {
	formatIpv4,
	isFixedAddress,
	isReservableAddress,
	isValidName,
	parseCidr,
	parseIpv4,
	type SiteRange,
} from "./names";

describe("device names", () => {
	test("a name is one lowercase DNS label", () => {
		expect(isValidName("plug-thor")).toBe(true);
		expect(isValidName("viktor-iphone")).toBe(true);
		expect(isValidName("a")).toBe(true);
		expect(isValidName("x".repeat(63))).toBe(true);
		expect(isValidName("x".repeat(64))).toBe(false);
		expect(isValidName("Plug-Thor")).toBe(false);
		expect(isValidName("-plug")).toBe(false);
		expect(isValidName("plug-")).toBe(false);
		expect(isValidName("plug.thor")).toBe(false);
		expect(isValidName("plug thor")).toBe(false);
		expect(isValidName("-")).toBe(false);
		expect(isValidName("")).toBe(false);
	});

	test("name.no-site-suffix: a name a person chose may name a site", () => {
		expect(isValidName("projector-london")).toBe(true);
		expect(isValidName("iphone-london")).toBe(true);
		expect(isValidName("mbp-london")).toBe(true);
		expect(isValidName("tv-sofia")).toBe(true);
		expect(isValidName("router-valchedrym")).toBe(true);
		expect(isValidName("cam-mladost3")).toBe(true);
		expect(isValidName("london")).toBe(true);
		expect(isValidName("sofia-tv-1")).toBe(true);
	});
});

describe("addresses", () => {
	test("parseIpv4 reads strict dotted quads; formatIpv4 inverts it", () => {
		expect(parseIpv4("192.168.8.20")).toBe(0xc0a80814);
		expect(parseIpv4("0.0.0.0")).toBe(0);
		expect(parseIpv4("255.255.255.255")).toBe(0xffffffff);
		expect(parseIpv4("192.168.8.020")).toBeNull();
		expect(parseIpv4("192.168.8.256")).toBeNull();
		expect(parseIpv4("192.168.8")).toBeNull();
		expect(parseIpv4(" 192.168.8.1")).toBeNull();
		expect(parseIpv4("fd00::1")).toBeNull();
		expect(formatIpv4(0xc0a80814)).toBe("192.168.8.20");
		expect(formatIpv4(0xffffffff)).toBe("255.255.255.255");
	});

	test("parseCidr gives the network and broadcast addresses", () => {
		expect(parseCidr("192.168.8.0/24")).toEqual({
			network: 0xc0a80800,
			broadcast: 0xc0a808ff,
		});
		expect(parseCidr("10.0.0.0/8")).toEqual({
			network: 0x0a000000,
			broadcast: 0x0affffff,
		});
		expect(parseCidr("192.168.8.0/33")).toBeNull();
		expect(parseCidr("192.168.8.1/24")).toBeNull();
		expect(parseCidr("192.168.8.0")).toBeNull();
	});

	const london: SiteRange = {
		lanCidr: "192.168.8.0/24",
		poolStart: "192.168.8.100",
		poolEnd: "192.168.8.249",
	};
	const sofia: SiteRange = {
		lanCidr: "192.168.1.0/24",
		poolStart: null,
		poolEnd: null,
	};

	test("reservation.outside-pool: a reservation is a host on the site's LAN, not the router, outside the pool", () => {
		expect(isReservableAddress("192.168.8.20", london)).toBe(true);
		expect(isReservableAddress("192.168.8.2", london)).toBe(true);
		expect(isReservableAddress("192.168.8.99", london)).toBe(true);
		expect(isReservableAddress("192.168.8.250", london)).toBe(true);
		expect(isReservableAddress("192.168.8.254", london)).toBe(true);
		expect(isReservableAddress("192.168.8.100", london)).toBe(false);
		expect(isReservableAddress("192.168.8.180", london)).toBe(false);
		expect(isReservableAddress("192.168.8.249", london)).toBe(false);
		expect(isReservableAddress("192.168.8.1", london)).toBe(false);
		expect(isReservableAddress("192.168.8.0", london)).toBe(false);
		expect(isReservableAddress("192.168.8.255", london)).toBe(false);
		expect(isReservableAddress("192.168.1.20", london)).toBe(false);
		expect(isReservableAddress("192.168.8.020", london)).toBe(false);
	});

	test("reservation.outside-pool: with no pool reported, any host on the LAN but the router", () => {
		expect(isReservableAddress("192.168.1.150", sofia)).toBe(true);
		expect(isReservableAddress("192.168.1.1", sofia)).toBe(false);
		expect(isReservableAddress("192.168.8.20", sofia)).toBe(false);
	});

	test("reservation.outside-pool: an unreadable pool refuses every address", () => {
		const broken: SiteRange = { ...london, poolEnd: "192.168.8.249/24" };
		expect(isReservableAddress("192.168.8.20", broken)).toBe(false);
	});

	test("a fixed address is a host on the London LAN, not the router (format 2)", () => {
		expect(isFixedAddress("192.168.8.20")).toBe(true);
		expect(isFixedAddress("192.168.8.2")).toBe(true);
		expect(isFixedAddress("192.168.8.254")).toBe(true);
		expect(isFixedAddress("192.168.8.1")).toBe(false);
		expect(isFixedAddress("192.168.8.0")).toBe(false);
		expect(isFixedAddress("192.168.8.255")).toBe(false);
		expect(isFixedAddress("192.168.8.256")).toBe(false);
		expect(isFixedAddress("192.168.8.020")).toBe(false);
		expect(isFixedAddress("192.168.9.20")).toBe(false);
		expect(isFixedAddress("10.0.20.215")).toBe(false);
		expect(isFixedAddress("192.168.8.20 ")).toBe(false);
	});
});
