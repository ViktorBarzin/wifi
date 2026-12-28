import { Card, CardContent } from "@viktorbarzin/ui";
import { Icon } from "#/components/icon";
import { PageHeader } from "@viktorbarzin/ui/shell";

/** What a page shows when its loader fails, e.g. "admins only". */
export function PageError({ title, error }: { title: string; error: unknown }) {
	return (
		<>
			<PageHeader className="px-0 pb-5 md:px-0 md:pb-7" title={title} />
			<Card className="border-destructive/30 bg-destructive/10">
				<CardContent className="flex items-start gap-3">
					<Icon name="alert" className="mt-0.5 text-destructive" />
					<p role="alert" className="text-[15px]">
						{error instanceof Error ? error.message : String(error)}
					</p>
				</CardContent>
			</Card>
		</>
	);
}
