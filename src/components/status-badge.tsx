import { Badge, cn } from "@viktorbarzin/ui";
import type { ComponentProps } from "react";

/**
 * The library Badge with a status tone: what a request, flag or house is
 * (open, granted, refused). success and warning are the app's two status
 * colours (src/theme.css); the rest are the library's own variants.
 */
const TONES = {
	info: { variant: "secondary", className: "" },
	success: { variant: "secondary", className: "bg-success-soft text-success" },
	warning: { variant: "secondary", className: "bg-warning-soft text-warning" },
	danger: { variant: "destructive", className: "" },
	muted: { variant: "outline", className: "text-muted-foreground" },
	strong: { variant: "default", className: "" },
} as const;

export type StatusTone = keyof typeof TONES;

export function StatusBadge({
	tone = "info",
	className,
	...props
}: Omit<ComponentProps<typeof Badge>, "variant"> & { tone?: StatusTone }) {
	const { variant, className: toneClass } = TONES[tone];
	return (
		<Badge variant={variant} className={cn(toneClass, className)} {...props} />
	);
}
