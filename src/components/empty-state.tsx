import type { ReactNode } from "react";

import { Card } from "#/components/ui/card";
import { HouseArt } from "./house-art";

/** A calm card for "nothing here": a title, a line or two, and what to do next. */
export function EmptyState({
	title,
	children,
	action,
	art = false,
}: {
	title: string;
	children?: ReactNode;
	action?: ReactNode;
	art?: boolean;
}) {
	return (
		<Card
			data-testid="empty-state"
			className="flex flex-col items-center gap-3 py-10 text-center"
		>
			{art ? <HouseArt variant="small" className="mb-1 w-36" /> : null}
			<h2 className="text-xl font-bold">{title}</h2>
			{children ? (
				<div className="max-w-md text-[15px] text-muted-foreground">
					{children}
				</div>
			) : null}
			{action ? <div className="mt-2">{action}</div> : null}
		</Card>
	);
}
