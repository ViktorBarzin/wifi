import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CLIENT_ID_HEADER, clientId } from "@viktorbarzin/realtime/client";
import { useState } from "react";

import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Select } from "#/components/ui/select";
import { deviceKeys } from "#/lib/query-keys";
import type { SuggestionDevice } from "#/lib/registry";
import { isRole, ROLES, type Role } from "#/lib/roles";
import { confirmMerge, renameDevice } from "#/server/registry.functions";

/** Small pieces the registry pages share. */

/** The headers a write sends, so the writing tab skips its own realtime event. */
export function writeHeaders(): Record<string, string> {
	return { [CLIENT_ID_HEADER]: clientId() };
}

/** `2026-11-22 15:49 UTC`: the same on the server and in the browser, so hydration matches. */
export function formatSeen(iso: string | null): string {
	return iso === null
		? "never"
		: `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

/**
 * `28 Dec, 14:05 UTC`: when something happened, in UTC so the server and the
 * browser render the same text.
 */
export function formatWhen(iso: string): string {
	const d = new Date(iso);
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${iso.slice(11, 16)} UTC`;
}

/**
 * `3 Jan`, with the year when it is not this year: an end date as its UTC
 * day, so the server and browser agree. For a picked day (23:59 local) that
 * is the day people meant at or east of UTC, but the day after west of it;
 * a preset end that falls between local and UTC midnight shows a day off.
 */
export function formatEndDate(iso: string, now: Date = new Date()): string {
	const d = new Date(iso);
	const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
	return d.getUTCFullYear() === now.getUTCFullYear()
		? day
		: `${day} ${d.getUTCFullYear()}`;
}

export function deviceTitle(device: { name: string | null }): string {
	return device.name ?? "Unnamed device";
}

export function ErrorText({ error }: { error: Error | null }) {
	return error ? (
		<p role="alert" className="text-sm text-destructive">
			{error.message}
		</p>
	) : null;
}

/** A role select: guest, then the fixed roles. */
export function RoleSelect({
	label,
	value,
	disabled,
	onChange,
}: {
	label: string;
	value: Role | null;
	disabled?: boolean;
	onChange: (role: Role | null) => void;
}) {
	return (
		<Select
			aria-label={label}
			className="min-h-9 w-auto py-1 text-sm"
			value={value ?? "guest"}
			disabled={disabled}
			onChange={(event) => {
				const v = event.target.value;
				onChange(isRole(v) ? v : null);
			}}
		>
			<option value="guest">guest</option>
			{ROLES.map((role) => (
				<option key={role} value={role}>
					{role}
				</option>
			))}
		</Select>
	);
}

/**
 * Rename a device: an owner renames their own, an admin any. Empty unnames
 * it. A taken or reserved name comes back as the error (name.unique).
 */
export function RenameForm({
	deviceId,
	name,
	label,
}: {
	deviceId: string;
	name: string | null;
	label: string;
}) {
	const queryClient = useQueryClient();
	const [value, setValue] = useState(name ?? "");
	const save = useMutation({
		mutationFn: () =>
			renameDevice({
				data: { deviceId, name: value.trim() === "" ? null : value.trim() },
				headers: writeHeaders(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<form
			className="flex flex-wrap items-center gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			<Input
				aria-label={label}
				className="min-h-9 w-48 font-mono text-sm"
				placeholder="name"
				value={value}
				onChange={(event) => setValue(event.target.value)}
			/>
			<Button
				type="submit"
				size="sm"
				variant="outline"
				disabled={value.trim() === (name ?? "") || save.isPending}
			>
				Rename
			</Button>
			<div className="w-full">
				<ErrorText error={save.error} />
			</div>
		</form>
	);
}

/** A device in a merge line: its name, owner and MACs, so two unnamed devices read apart. */
export function describeDevice(d: SuggestionDevice): string {
	const who = d.owner ? `, ${d.owner.name}'s` : "";
	return `${deviceTitle(d)}${who} (${d.macs.join(", ")})`;
}

/**
 * Confirm merging `source` into `target`: the person picks which name and
 * owner survive; an admin also picks the role (merge.choose-survivor). A
 * non-admin's merge keeps a role only when both devices had it
 * (merge.no-role-gain), which the registry enforces.
 */
export function MergeForm({
	source,
	target,
	admin,
	onDone,
}: {
	source: SuggestionDevice;
	target: SuggestionDevice;
	admin: boolean;
	onDone?: () => void;
}) {
	const queryClient = useQueryClient();
	const names = [...new Set([target.name, source.name])];
	const owners = [
		...new Map(
			[target.owner, source.owner].map((o) => [o?.id ?? "", o]),
		).values(),
	];
	const [name, setName] = useState(target.name ?? source.name);
	const [ownerId, setOwnerId] = useState(
		target.owner?.id ?? source.owner?.id ?? null,
	);
	const [role, setRole] = useState<Role | null>(target.role ?? source.role);
	const merge = useMutation({
		mutationFn: () =>
			confirmMerge({
				data: {
					sourceId: source.id,
					targetId: target.id,
					name,
					ownerId,
					...(admin ? { role } : {}),
				},
				headers: writeHeaders(),
			}),
		onSuccess: () => onDone?.(),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	const keptRole = admin
		? role
		: source.role === target.role
			? target.role
			: null;
	return (
		<form
			className="flex flex-col gap-3 text-[15px]"
			onSubmit={(event) => {
				event.preventDefault();
				merge.mutate();
			}}
		>
			<p>
				Merge {describeDevice(source)} into {describeDevice(target)}.
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<span className="flex items-center gap-2 font-semibold">
					Name
					<Select
						aria-label="Name to keep"
						className="min-h-9 w-auto py-1 text-sm"
						value={name ?? ""}
						onChange={(event) =>
							setName(event.target.value === "" ? null : event.target.value)
						}
					>
						{names.map((n) => (
							<option key={n ?? ""} value={n ?? ""}>
								{n ?? "no name"}
							</option>
						))}
					</Select>
				</span>
				<span className="flex items-center gap-2 font-semibold">
					Owner
					<Select
						aria-label="Owner to keep"
						className="min-h-9 w-auto py-1 text-sm"
						value={ownerId ?? ""}
						onChange={(event) =>
							setOwnerId(event.target.value === "" ? null : event.target.value)
						}
					>
						{owners.map((o) => (
							<option key={o?.id ?? ""} value={o?.id ?? ""}>
								{o?.name ?? "nobody"}
							</option>
						))}
					</Select>
				</span>
				{admin ? (
					<span className="flex items-center gap-2 font-semibold">
						Role
						<RoleSelect label="Role to keep" value={role} onChange={setRole} />
					</span>
				) : (
					<span className="text-muted-foreground" data-testid="merge-role">
						Role after the merge: {keptRole ?? "guest"}
					</span>
				)}
			</div>
			<div>
				<Button type="submit" size="sm" disabled={merge.isPending}>
					Merge
				</Button>
			</div>
			<ErrorText error={merge.error} />
		</form>
	);
}
