import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "#/lib/utils";

const badgeVariants = cva(
	"inline-flex w-max max-w-full items-center gap-1.5 rounded-full px-2.5 py-0.5 text-sm leading-[1.5] font-bold whitespace-nowrap",
	{
		variants: {
			tone: {
				sky: "bg-sky text-[#32575e] dark:text-foreground",
				green: "bg-mint text-leaf",
				amber: "bg-honey text-gold",
				clay: "bg-rose text-clay",
				soft: "bg-muted text-muted-foreground",
				ink: "bg-foreground text-background",
			},
		},
		defaultVariants: { tone: "sky" },
	},
);

function Badge({
	className,
	tone,
	...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
	return (
		<span
			data-slot="badge"
			className={cn(badgeVariants({ tone }), className)}
			{...props}
		/>
	);
}

export { Badge, badgeVariants };
