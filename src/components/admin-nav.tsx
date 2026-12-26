import { Link } from "@tanstack/react-router";

const LINKS = [
	{ to: "/", label: "This device" },
	{ to: "/admin", label: "Devices" },
	{ to: "/admin/people", label: "People" },
	{ to: "/admin/merges", label: "Merges" },
	{ to: "/admin/conflicts", label: "Conflicts" },
	{ to: "/admin/sites", label: "Sites" },
	{ to: "/admin/requests", label: "Requests" },
] as const;

/** The admin pages' navigation; the root shows it on every /admin page. */
export function AdminNav() {
	return (
		<nav
			aria-label="Admin"
			className="mx-auto flex max-w-5xl flex-wrap gap-x-4 gap-y-1 border-b px-4 py-2 text-sm sm:px-6"
		>
			{LINKS.map((link) => (
				<Link
					key={link.to}
					to={link.to}
					activeOptions={{ exact: true }}
					className="text-muted-foreground underline-offset-4 hover:underline"
					activeProps={{ className: "font-medium text-foreground" }}
				>
					{link.label}
				</Link>
			))}
		</nav>
	);
}

/** What an admin page shows when its loader fails, e.g. "admins only". */
export function AdminError({
	title,
	error,
}: {
	title: string;
	error: unknown;
}) {
	return (
		<main className="mx-auto max-w-xl p-6">
			<h1 className="mb-3 text-2xl font-semibold">{title}</h1>
			<p role="alert">
				{error instanceof Error ? error.message : String(error)}
			</p>
		</main>
	);
}
