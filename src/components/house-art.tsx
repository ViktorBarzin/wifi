import { cn } from "@viktorbarzin/ui";

/**
 * The drawn house, an illustration in public/: "hero" is the cottage in its
 * landscape (the This device banner), fading in from the left; "small" is
 * the cottage alone (house cards). Decorative only.
 */
export function HouseArt({
	variant,
	className,
}: {
	variant: "hero" | "small";
	className?: string;
}) {
	return variant === "hero" ? (
		<img
			alt=""
			aria-hidden="true"
			data-testid="house-art"
			src="/house-landscape.svg"
			className={cn(
				"pointer-events-none object-contain object-right-bottom mask-l-from-60% mask-l-to-100%",
				className,
			)}
		/>
	) : (
		<img
			alt=""
			aria-hidden="true"
			data-testid="house-art"
			src="/house-small.svg"
			className={cn("h-auto w-40", className)}
		/>
	);
}
