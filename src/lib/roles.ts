/**
 * The Device roles, the same at every site (role.fixed-list). Client-safe: no
 * server imports. A device with no role is a guest; the routers keep only the
 * devices that have one.
 */
export const ROLES = [
	"admin",
	"storage",
	"iot",
	"infra-ha",
	"infra-k8s",
	"media",
] as const;

export type Role = (typeof ROLES)[number];

export function isRole(value: string): value is Role {
	return (ROLES as readonly string[]).includes(value);
}

/** What a signed-in person's groups say about them. */
export interface Who {
	member: boolean;
	admin: boolean;
}

/** The role a person may give their own device: admins group admin, users group storage. */
export function roleOf(who: Who): Role | null {
	if (who.admin) return "admin";
	if (who.member) return "storage";
	return null;
}

/** On the device they are on, a person may set their own role or guest (null), nothing else. */
export function mayAssignOwn(who: Who, role: Role | null): boolean {
	const own = roleOf(who);
	if (own === null) return false;
	return role === null || role === own;
}

/** Each role in a few words, for badges, chips and lists. */
export const ROLE_SUMMARY: Record<Role | "guest", string> = {
	admin: "Everything",
	storage: "Family files",
	"infra-ha": "Home-automation hub",
	"infra-k8s": "Server machines",
	media: "TVs and speakers",
	iot: "Smart plugs and sensors",
	guest: "Visitors, no role",
};

/** The roles from most access to least, guest last. */
export const ROLES_BY_ACCESS: readonly (Role | "guest")[] = [
	"admin",
	"infra-k8s",
	"infra-ha",
	"media",
	"storage",
	"iot",
	"guest",
];

/**
 * One destination a role reaches: a CIDR and either a protocol with ports in
 * iptables multiport syntax (`443`, `80,443`, `8000:8100`), or every protocol
 * and port (`proto: "any"`, `ports: "any"`).
 */
export interface Grant {
	dst: string;
	proto: "tcp" | "udp" | "any";
	ports: string;
	/**
	 * Who it is, only when the address is not a registry device (whose name
	 * the server supplies, #/lib/access HostNames). Display only: the router
	 * contract and the tailnet policy ignore it.
	 */
	name?: string;
	/** What it is for, in plain words. Display only. */
	what?: string;
}

/** `<dst> <proto>/<ports>`, or `<dst> any`: a grant as the router contract's `all` and `role` lines write it. */
export function grantSpec(grant: Grant): string {
	return grant.proto === "any"
		? `${grant.dst} any`
		: `${grant.dst} ${grant.proto}/${grant.ports}`;
}

export const SIGNIN = "10.0.20.215/32";
export const SYSLOG = "10.0.20.208/32";
export const TRAEFIK = "10.0.20.203/32";

/**
 * What every device on a main LAN reaches on its way to the homelab: the
 * sign-in page, the log collector and the cluster's web entry point
 * (role.everyone-reaches).
 */
export const EVERYONE_GRANTS: readonly Grant[] = [
	{
		dst: SIGNIN,
		proto: "tcp",
		ports: "443",
		name: "sign-in page",
		what: "this page and signing in",
	},
	{
		dst: SYSLOG,
		proto: "tcp",
		ports: "514",
		name: "log collector",
		what: "device logs",
	},
	{
		dst: TRAEFIK,
		proto: "tcp",
		ports: "443",
		name: "web gateway",
		what: "the cluster's web services",
	},
];

/**
 * What each role reaches beyond EVERYONE_GRANTS, the same at every site and
 * on the tailnet (role.same-everywhere). Every role has at least one grant,
 * since the router agent refuses a device whose role has none; iot reaches
 * nothing extra, so its one grant repeats the sign-in page.
 */
export const ROLE_GRANTS: Record<Role, readonly Grant[]> = {
	admin: [
		{
			dst: "0.0.0.0/0",
			proto: "any",
			ports: "any",
			name: "every network",
			what: "every port",
		},
	],
	storage: [
		{ dst: "192.168.1.13/32", proto: "tcp", ports: "445", what: "file shares" },
	],
	"infra-ha": [
		{
			dst: "192.168.1.127/32",
			proto: "tcp",
			ports: "2049",
			what: "NFS backups",
		},
		{
			dst: "10.0.20.200/32",
			proto: "tcp",
			ports: "19532,8554,8080,5432",
			name: "server host",
			what: "journal upload, vacuum camera, history database",
		},
		{
			dst: "10.0.20.100/32",
			proto: "tcp",
			ports: "6443",
			name: "cluster API",
			what: "starting and stopping the vacuum camera",
		},
		{
			dst: TRAEFIK,
			proto: "tcp",
			ports: "443",
			name: "web gateway",
			what: "Frigate camera events",
		},
	],
	"infra-k8s": [
		{
			dst: "10.0.20.0/24",
			proto: "any",
			ports: "any",
			name: "the Server network",
			what: "every port",
		},
	],
	media: [
		{
			dst: TRAEFIK,
			proto: "tcp",
			ports: "443",
			name: "web gateway",
			what: "the cluster's web services",
		},
	],
	iot: [
		{
			dst: SIGNIN,
			proto: "tcp",
			ports: "443",
			name: "sign-in page",
			what: "this page and signing in",
		},
	],
};
