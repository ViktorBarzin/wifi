/**
 * Open ports (specs/001-device-registry, ports.*), client-safe: the schemes
 * a web port answers on and the link to its page.
 */

export const WEB_SCHEMES = ["http", "https"] as const;
/** The scheme a port answered an HTTP request on. */
export type WebScheme = (typeof WEB_SCHEMES)[number];

const DEFAULT_PORT: Record<WebScheme, number> = { http: 80, https: 443 };

/** The link to a web port's page; the scheme's own default port is left out (ports.show-admin). */
export function portUrl(scheme: WebScheme, ip: string, port: number): string {
	const host = ip.includes(":") ? `[${ip}]` : ip;
	return port === DEFAULT_PORT[scheme]
		? `${scheme}://${host}/`
		: `${scheme}://${host}:${port}/`;
}
