import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardTitle,
} from "@viktorbarzin/ui";
import {
	describeDevice,
	ErrorText,
	MergeForm,
	writeHeaders,
} from "#/components/registry";
import { deviceKeys } from "#/lib/query-keys";
import type { MergeSuggestionView } from "#/lib/registry";
import { dismissSuggestion } from "#/server/registry.functions";

/**
 * Merge suggestions about a person's devices (edit.owner-names-merges): they
 * merge two when they own both, or say the two are not the same device.
 */
export function Suggestions({
	suggestions,
	personId,
	admin,
}: {
	suggestions: MergeSuggestionView[];
	personId: string | null;
	admin: boolean;
}) {
	const queryClient = useQueryClient();
	const dismiss = useMutation({
		mutationFn: (s: MergeSuggestionView) =>
			dismissSuggestion({
				data: { deviceId: s.device.id, targetId: s.target.id },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	if (suggestions.length === 0) return null;
	return (
		<Card data-testid="suggestions">
			<CardContent>
				<CardTitle role="heading" aria-level={2}>
					Possible duplicates
				</CardTitle>
				<CardDescription>
					One device can show up twice, for example after it changed its
					address. Merging keeps one record.
				</CardDescription>
				<ul className="mt-4 flex flex-col divide-y">
					{suggestions.map((s) => {
						const ownsBoth =
							personId !== null &&
							s.device.owner?.id === personId &&
							s.target.owner?.id === personId;
						return (
							<li
								key={`${s.device.id}-${s.target.id}`}
								className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0"
								data-testid="suggestion"
							>
								<p className="text-[15px]">
									<b className="[overflow-wrap:anywhere]">
										{describeDevice(s.device)}
									</b>{" "}
									is probably{" "}
									<b className="[overflow-wrap:anywhere]">
										{describeDevice(s.target)}
									</b>
									: {s.evidence.join("; ")}
								</p>
								{ownsBoth || admin ? (
									<MergeForm
										source={s.device}
										target={s.target}
										admin={admin}
									/>
								) : (
									<p className="text-sm text-muted-foreground">
										Claim both devices to merge them yourself, or ask an admin.
									</p>
								)}
								<div>
									<Button
										className="max-md:min-h-11"
										size="sm"
										variant="outline"
										disabled={dismiss.isPending}
										onClick={() => dismiss.mutate(s)}
									>
										Not the same device
									</Button>
								</div>
							</li>
						);
					})}
				</ul>
				<ErrorText error={dismiss.error} />
			</CardContent>
		</Card>
	);
}
