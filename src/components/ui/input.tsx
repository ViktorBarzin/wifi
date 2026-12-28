import type * as React from "react";
import { cn } from "#/lib/utils";

/** The field look shared by inputs, textareas and selects (mock A). */
export const fieldClass =
	"w-full min-w-0 rounded-[10px] border border-input bg-card px-3 text-base text-foreground transition-colors outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
	return (
		<input
			type={type}
			data-slot="input"
			className={cn(fieldClass, "min-h-11 py-2", className)}
			{...props}
		/>
	);
}

export { Input };
