import { cn } from "@viktorbarzin/ui";
import type * as React from "react";

/** Line icons drawn on a 24-unit grid, from design mock A. No icon package. */
const PATHS = {
	tablet: "M6 2h12q2 0 2 2v16q0 2-2 2H6q-2 0-2-2V4q0-2 2-2 M11 18.5h2",
	phone: "M8 2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2V4q0-2 2-2 M11 18.5h2",
	laptop: "M4 16V5q0-1 1-1h14q1 0 1 1v11M2 17h20l-1 3H3z",
	devices:
		"M12 17H4q-2 0-2-2V5q0-2 2-2h14q2 0 2 2v2M6 21h5m-2-4v4M15 10h7v11h-7z",
	key: "M13 14a6 6 0 1 0-3-3L2 19v3h4v-3h3v-3h2zM17 7h.01",
	map: "M3 5l6-3 6 3 6-3v17l-6 3-6-3-6 3z M9 2v17M15 5v17",
	shield: "M12 2q4 3 9 3v6q0 7-9 11Q3 18 3 11V5q5 0 9-3zM8 12l3 3 5-6",
	down: "M6 9l6 6 6-6",
	right: "M9 6l6 6-6 6",
	arrow: "M3 12h17m-7-7 7 7-7 7",
	home: "M2 11l10-9 10 9M5 9v12h5v-6h4v6h5V9",
	wifi: "M2 8q10-9 20 0M5 12q7-6 14 0M8 16q4-3 8 0M12 20v-.5",
	user: "M4 21q0-7 8-7t8 7M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0",
	log: "M5 2h11l4 4v16H5zM9 9h6m-6 4h7m-7 4h4",
	gateway:
		"M2 12h20M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M12 2q-8 10 0 20 8-10 0-20",
	check: "M4 12l5 5L20 6",
	plus: "M12 5v14M5 12h14",
	minus: "M5 12h14",
	folder: "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20",
	clock: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M12 6v6l4 2",
	close: "M6 6l12 12M6 18 18 6",
	edit: "M3 21l5-1 13-13-4-4L4 16zM14 6l4 4",
	search: "M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0M15 15l6 6",
	server: "M3 3h18v7H3zM3 14h18v7H3zM7 6.5h1M7 17.5h1",
	alert: "M12 3 2 20h20zM12 10v4M12 17v.5",
	signOut: "M15 4h4q1 0 1 1v14q0 1-1 1h-4M10 8l-4 4 4 4M6 12h11",
	people:
		"M2 20q0-6 7-6t7 6M5 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M16 4a3.5 3.5 0 0 1 0 7M18 14q4 1 4 6",
	merge: "M6 3v6q0 4 4 6l2 1q4 2 4 5M18 3v6q0 3-3 5M6 21v-1",
	conflict: "M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M12 7v6M12 16.5v.5",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
	name,
	size = 20,
	className,
	...props
}: { name: IconName; size?: number } & React.ComponentProps<"svg">) {
	return (
		<svg
			aria-hidden="true"
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeLinecap="round"
			strokeLinejoin="round"
			strokeWidth={1.85}
			className={cn("shrink-0", className)}
			{...props}
		>
			<path d={PATHS[name]} />
		</svg>
	);
}

/** The key in a role badge (mock D), drawn on a 16-unit grid. */
export function KeyGlyph({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 16 16"
			className={cn("size-[1em] shrink-0", className)}
		>
			<circle
				cx="5"
				cy="8"
				r="3.1"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.9"
			/>
			<path
				d="M8.1 8h6.6M12.4 8v2.7M14.6 8v2"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.9"
				strokeLinecap="round"
			/>
		</svg>
	);
}

/** The dashed ring a guest wears in place of a key. */
export function RingGlyph({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 16 16"
			className={cn("size-[1em] shrink-0", className)}
		>
			<circle
				cx="8"
				cy="8"
				r="4.6"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.7"
				strokeDasharray="2.4 2.1"
			/>
		</svg>
	);
}
