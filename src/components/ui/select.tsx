import type * as React from "react";
import { cn } from "#/lib/utils";
import { fieldClass } from "./input";

/** A native select in the field look: the phone's own picker, no script. */
function Select({ className, ...props }: React.ComponentProps<"select">) {
	return (
		<select
			data-slot="select"
			className={cn(fieldClass, "min-h-11 py-2 pr-8", className)}
			{...props}
		/>
	);
}

export { Select };
