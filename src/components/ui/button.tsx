import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type * as React from "react";
import { cn } from "#/lib/utils";

const buttonVariants = cva(
	"inline-flex shrink-0 items-center justify-center gap-2 rounded-md border text-[15px] font-bold tracking-[-0.01em] whitespace-nowrap transition-colors outline-none disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
	{
		variants: {
			variant: {
				default:
					"border-primary bg-primary text-primary-foreground hover:border-primary-hover hover:bg-primary-hover",
				destructive:
					"border-destructive bg-destructive text-destructive-foreground hover:opacity-90",
				outline:
					"border-input bg-card text-foreground hover:border-muted-foreground hover:bg-background",
				secondary:
					"border-transparent bg-secondary text-secondary-foreground hover:bg-accent",
				ghost:
					"border-transparent text-foreground hover:bg-accent hover:text-accent-foreground",
				link: "border-transparent px-0 text-primary underline-offset-4 hover:underline",
			},
			size: {
				default: "min-h-11 px-4 py-2 has-[>svg]:px-3.5",
				xs: "min-h-7 gap-1 rounded-sm px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
				sm: "min-h-9 gap-1.5 rounded-sm px-3 text-sm has-[>svg]:px-2.5",
				lg: "min-h-12 px-6 has-[>svg]:px-4",
				icon: "size-11",
				"icon-xs": "size-7 rounded-sm [&_svg:not([class*='size-'])]:size-3",
				"icon-sm": "size-9 rounded-sm",
				"icon-lg": "size-12",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

function Button({
	className,
	variant = "default",
	size = "default",
	asChild = false,
	...props
}: React.ComponentProps<"button"> &
	VariantProps<typeof buttonVariants> & {
		asChild?: boolean;
	}) {
	const Comp = asChild ? Slot.Root : "button";

	return (
		<Comp
			data-slot="button"
			data-variant={variant}
			data-size={size}
			className={cn(buttonVariants({ variant, size, className }))}
			{...props}
		/>
	);
}

export { Button, buttonVariants };
