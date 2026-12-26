/**
 * Bearer tokens of the router API and the registry's consumers. Compared as
 * SHA-256 digests with timingSafeEqual, so neither the content nor the
 * length of an expected token leaks through timing.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import { type Consumer, registryToken, routerTokens } from "./env.server";

function digest(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function bearer(request: Request): string | null {
	const match = /^Bearer (\S+)$/.exec(
		request.headers.get("authorization") ?? "",
	);
	return match?.[1] ?? null;
}

/** True when the request carries `expected` as its bearer token. */
export function bearerAuthorized(
	request: Request,
	expected: string | null,
): boolean {
	if (!expected) return false;
	const given = bearer(request);
	if (!given) return false;
	return timingSafeEqual(digest(given), digest(expected));
}

/**
 * The site whose router token the request carries, or null. Every token is
 * compared, so the time taken does not say which one matched.
 */
export function siteForRequest(
	request: Request,
	tokens: ReadonlyMap<string, string> = routerTokens(),
): string | null {
	const given = bearer(request);
	if (!given) return null;
	const mine = digest(given);
	let site: string | null = null;
	for (const [token, id] of tokens)
		if (timingSafeEqual(mine, digest(token))) site = id;
	return site;
}

/** True when the request carries `consumer`'s own token (consumer.cluster-only). */
export function consumerAuthorized(
	request: Request,
	consumer: Consumer,
	tokenOf: (consumer: Consumer) => string | null = registryToken,
): boolean {
	return bearerAuthorized(request, tokenOf(consumer));
}
