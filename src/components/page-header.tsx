import type { ReactNode } from "react";

/** A page's serif title, a lead line under it and actions on the right. */
export function PageHeader({
	title,
	lead,
	actions,
}: {
	title: string;
	lead?: ReactNode;
	actions?: ReactNode;
}) {
	return (
		<div className="mb-5 flex flex-wrap items-end justify-between gap-4 sm:mb-7">
			<div className="min-w-0">
				<h1 className="text-[38px] sm:text-[clamp(38px,4vw,50px)]">{title}</h1>
				{lead ? (
					<div className="mt-2.5 max-w-2xl text-[15px] text-muted-foreground sm:text-base">
						{lead}
					</div>
				) : null}
			</div>
			{actions ? (
				<div className="flex flex-wrap items-center gap-2">{actions}</div>
			) : null}
		</div>
	);
}
