import { useId } from "react";
import { cn } from "#/lib/utils";

/**
 * The drawn house from design mock A, as inline SVG: "hero" is the cottage
 * in its landscape (the This device banner), "small" the cottage alone (empty
 * states, house cards). Decorative only. The hero fades into the banner's
 * `--hero` colour, so it follows the light and dark schemes.
 */
export function HouseArt({
	variant,
	className,
}: {
	variant: "hero" | "small";
	className?: string;
}) {
	return variant === "hero" ? (
		<Landscape className={className} />
	) : (
		<svg
			aria-hidden="true"
			data-testid="house-art"
			viewBox="-14 6 298 154"
			className={cn("h-auto w-40", className)}
		>
			<Cottage />
		</svg>
	);
}

function Tree({
	x,
	y,
	s,
	fill,
}: {
	x: number;
	y: number;
	s: number;
	fill: string;
}) {
	return (
		<g transform={`translate(${x} ${y}) scale(${s})`}>
			<path fill={fill} d="M0 3C-53 3-17-134 0-129S48 6 0 3" />
			<path
				stroke="#234f40"
				strokeWidth="3"
				fill="none"
				d="M0 15V-83m0 54 12-15M0-51l-9-13"
			/>
		</g>
	);
}

function Cottage() {
	return (
		<g>
			<Tree x={28} y={140} s={0.86} fill="#527c60" />
			<Tree x={3} y={146} s={0.49} fill="#91a45b" />
			<Tree x={243} y={143} s={1.04} fill="#305d4e" />
			<Tree x={267} y={146} s={0.6} fill="#91a45b" />
			<path fill="#a94124" d="M171 15h18v50h-18zM168 11h24v8h-24z" />
			<path fill="#efb881" d="M57 74H218V155H57z" />
			<path fill="#c84e2a" d="M32 79L80 20H188L232 79Z" />
			<path fill="#fff0cb" d="M49 73L98 21 148 73V155H49Z" />
			<path fill="#c84e2a" d="M31 79L95 13H108L166 79H148L99 29 49 79Z" />
			<path fill="#b13f22" d="M99 29L148 79H166L108 13H95Z" opacity=".42" />
			<circle cx="99" cy="64" r="12" fill="#fffaf0" />
			<circle cx="99" cy="64" r="8" fill="#41675f" />
			<path stroke="#fff" strokeWidth="2" d="M99 55v18M90 64h18" />
			<path fill="#2b5649" d="M80 155V111a19 19 0 0 1 38 0v44" />
			<circle cx="109" cy="128" r="2.6" fill="#f3c475" />
			<g transform="translate(171 100)">
				<rect fill="#fffdf3" x="-4" y="-4" width="32" height="39" />
				<path fill="#345950" d="M0 0h24v31H0z" />
				<path stroke="#fff1d2" strokeWidth="2.4" d="M12 0v31M0 13h24" />
				<path stroke="#a46342" strokeWidth="4" d="M-5 36h34" />
			</g>
			<path
				fill="#658949"
				d="M-12 155q12-31 31-15 17-44 48 0l6 15M134 155q9-22 26-15 18-21 25 0 29-34 46-9 24-21 51 24"
			/>
			<path stroke="#34583a" strokeWidth="4" d="M-12 156H282" />
		</g>
	);
}

function Landscape({ className }: { className?: string }) {
	const id = useId().replace(/:/g, "");
	const fade = `fade-${id}`;
	const grain = `grain-${id}`;
	return (
		<svg
			aria-hidden="true"
			data-testid="house-art"
			viewBox="0 0 580 240"
			preserveAspectRatio="xMaxYMax meet"
			className={cn("pointer-events-none", className)}
		>
			<defs>
				<linearGradient id={fade}>
					<stop offset="0" style={{ stopColor: "var(--hero)" }} />
					<stop
						offset="1"
						style={{ stopColor: "var(--hero)", stopOpacity: 0 }}
					/>
				</linearGradient>
				<filter id={grain}>
					<feTurbulence type="fractalNoise" baseFrequency=".7" numOctaves={3} />
				</filter>
			</defs>
			<circle cx="463" cy="79" r="53" fill="#ffce72" />
			<path
				fill="#fffdf3"
				d="M76 85q4-11 20-10 14-30 37-6 28-5 37 16M488 71q9-13 25-12 12-22 33-4 23-3 32 16"
			/>
			<path
				fill="#aac4af"
				d="M0 189Q100 149 187 167Q251 142 347 166Q473 152 580 110V240H0Z"
			/>
			<path fill="#92a86e" d="M0 190Q118 127 306 199T580 148V240H0Z" />
			<path fill="#bcc67c" d="M0 223Q141 197 299 195T580 167V240H0Z" />
			<g transform="translate(238 51) scale(.93)">
				<Cottage />
			</g>
			<path
				fill="#f9e3ad"
				d="M314 196Q286 210 323 217T322 240H393Q415 213 360 207T349 196Z"
			/>
			<path
				fill="#3b684f"
				d="M378 240Q442 214 485 220Q497 183 516 200Q534 162 558 188Q568 172 580 174V240M10 240Q109 193 167 217Q181 199 207 224L265 240"
			/>
			<path
				d="M238 59q8 0 11 6 4-7 11-7m8-18q7 0 10 5 4-6 10-6"
				fill="none"
				stroke="#37594d"
				strokeWidth="2.5"
				strokeLinecap="round"
			/>
			<g fill="#ffc758">
				{[0, 1, 2, 3, 4, 5].map((i) => (
					<circle
						key={i}
						cx={492 + i * 15}
						cy={222 - i * 3 + (i % 2) * 9}
						r="3"
					/>
				))}
			</g>
			<path
				d="M0 0h580v240H0z"
				filter={`url(#${grain})`}
				opacity=".10"
				style={{ mixBlendMode: "multiply" }}
			/>
			<path fill={`url(#${fade})`} d="M0 0H224V240H0Z" />
		</svg>
	);
}
