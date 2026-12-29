import { cn } from "@viktorbarzin/ui";
import type { ComponentProps } from "react";

/**
 * A native <select> drawn like the library's Input: the phone's own picker
 * and plain form values. The library's Select is a Base UI popup, a
 * different control; until it ships shadcn's native-select, this stays here.
 */
export function NativeSelect({
	className,
	...props
}: ComponentProps<"select">) {
	return (
		<select
			data-slot="native-select"
			className={cn(
				"h-8 w-full min-w-0 max-md:min-h-11 rounded-lg border border-input bg-transparent px-2.5 py-1 pr-8 text-base transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive md:text-sm dark:bg-input/30",
				className,
			)}
			{...props}
		/>
	);
}
