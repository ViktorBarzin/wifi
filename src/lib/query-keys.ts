/**
 * TanStack Query keys, in one place. Biome has no TanStack Query lint, so a
 * typo'd key would silently never invalidate; build every key here.
 *
 * Every registry write publishes `keys: [deviceKeys.all]`, and invalidation
 * matches by prefix, so every key below nests under `deviceKeys.all`.
 */
const all = ["devices"] as const;

export const deviceKeys = {
	all,
	/** Every Known device (admin). */
	known: [...all, "known"] as const,
	/** The device this page is on, and the signed-in person's devices and suggestions. */
	thisDevice: [...all, "this"] as const,
	people: [...all, "people"] as const,
	/** Accounts seen at sign-in, to link to people. */
	accounts: [...all, "accounts"] as const,
	suggestions: [...all, "suggestions"] as const,
	conflicts: (includeDismissed: boolean) =>
		[...all, "conflicts", includeDismissed] as const,
	sites: [...all, "sites"] as const,
	/** The tailnet push's last outcome (admin). */
	tailnet: [...all, "tailnet"] as const,
};
