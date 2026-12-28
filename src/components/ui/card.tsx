import type * as React from "react";
import { cn } from "#/lib/utils";

/** A white panel with mock A's 18px radius and hairline border. */
function Card({ className, ...props }: React.ComponentProps<"section">) {
	return (
		<section
			data-slot="card"
			className={cn(
				"min-w-0 rounded-xl border bg-card p-5 text-card-foreground shadow-[0_2px_3px_#312f1b05] sm:px-7 sm:py-6",
				className,
			)}
			{...props}
		/>
	);
}

function CardTitle({ className, ...props }: React.ComponentProps<"h2">) {
	return (
		<h2
			data-slot="card-title"
			className={cn("text-xl leading-tight font-bold", className)}
			{...props}
		/>
	);
}

function CardLead({ className, ...props }: React.ComponentProps<"p">) {
	return (
		<p
			data-slot="card-lead"
			className={cn("mt-1.5 text-[15px] text-muted-foreground", className)}
			{...props}
		/>
	);
}

export { Card, CardLead, CardTitle };
