import { Card } from "#/components/ui/card";
import { Icon } from "#/components/ui/icon";
import { PageHeader } from "./page-header";

/** What a page shows when its loader fails, e.g. "admins only". */
export function PageError({ title, error }: { title: string; error: unknown }) {
	return (
		<>
			<PageHeader title={title} />
			<Card className="flex items-start gap-3 border-rose bg-rose/40">
				<Icon name="alert" className="mt-0.5 text-clay" />
				<p role="alert" className="text-[15px]">
					{error instanceof Error ? error.message : String(error)}
				</p>
			</Card>
		</>
	);
}
