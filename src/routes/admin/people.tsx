import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardTitle,
	Input,
} from "@viktorbarzin/ui";
import { EmptyState } from "@viktorbarzin/ui/patterns";
import { PageHeader } from "@viktorbarzin/ui/shell";
import { useId, useState } from "react";
import { app } from "#/app.config";
import { NativeSelect } from "#/components/native-select";
import { PageError } from "#/components/page-error";
import { ErrorText, writeHeaders } from "#/components/registry";
import { deviceKeys } from "#/lib/query-keys";
import type { PersonView } from "#/lib/registry";
import { getAccessStatus, getAdminOverview } from "#/server/access.functions";
import {
	type AccountView,
	createPerson,
	deletePerson,
	listAccounts,
	listPeople,
	updatePerson,
} from "#/server/registry.functions";

/**
 * The household people who can own devices (owner.people-list): a name, an
 * optional sign-in account, picked by username from the accounts that have
 * signed in, and an optional Home Assistant person at each house. Admins only.
 */
export const Route = createFileRoute("/admin/people")({
	loader: async ({ context }) => {
		const status = await getAccessStatus({
			data: { returnTo: "/admin/people" },
		});
		if (!status.signedIn)
			throw redirect({ href: status.signInUrl, reloadDocument: true });
		await getAdminOverview();
		await Promise.all([
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.people,
				queryFn: () => listPeople(),
			}),
			context.queryClient.ensureQueryData({
				queryKey: deviceKeys.accounts,
				queryFn: () => listAccounts(),
			}),
		]);
		return { realtime: status.realtime };
	},
	component: PeoplePage,
	errorComponent: ({ error }) => <PageError title="People" error={error} />,
});

interface PersonFields {
	name: string;
	authSub: string;
	haPersonSofia: string;
	haPersonLondon: string;
}

const EMPTY: PersonFields = {
	name: "",
	authSub: "",
	haPersonSofia: "",
	haPersonLondon: "",
};

function fieldsOf(p: PersonView): PersonFields {
	return {
		name: p.name,
		authSub: p.authSub ?? "",
		haPersonSofia: p.haPersonSofia ?? "",
		haPersonLondon: p.haPersonLondon ?? "",
	};
}

function PeoplePage() {
	const { realtime } = Route.useLoaderData();
	const people = useQuery({
		queryKey: deviceKeys.people,
		queryFn: () => listPeople(),
		refetchInterval: realtime ? false : app.pollMs,
	});
	// Sign-ins publish no realtime event, so poll for new accounts.
	const accounts = useQuery({
		queryKey: deviceKeys.accounts,
		queryFn: () => listAccounts(),
		refetchInterval: app.pollMs,
	});
	const accountList = accounts.data ?? [];
	const peopleList = people.data ?? [];
	return (
		<>
			<PageHeader
				className="px-0 pb-5 md:px-0 md:pb-7"
				title="People"
				description="The household people who can own devices. Someone who claims a device, or gives one their role, becomes a new person under their username unless their account is linked to a person here already. So link an account before its owner uses the device page."
			/>
			<Card className="mb-6">
				<CardContent>
					<CardTitle role="heading" aria-level={2}>
						Add a person
					</CardTitle>
					<CardDescription>
						An account is listed once it has signed in to {app.displayName}.
						Home Assistant persons are the person.* ids at each house.
					</CardDescription>
					<div className="mt-4">
						<PersonForm
							key="new"
							initial={EMPTY}
							action="Add person"
							labelFor="new person"
							accounts={accountList}
							people={peopleList}
							onSubmit={(fields) =>
								createPerson({ data: fields, headers: writeHeaders() })
							}
							resetOnSuccess
						/>
					</div>
				</CardContent>
			</Card>
			{peopleList.length > 0 ? (
				<ul className="grid gap-4 lg:grid-cols-2" data-testid="people">
					{peopleList.map((p) => (
						<li
							key={`${p.id}-${p.name}-${p.authSub}-${p.haPersonSofia}-${p.haPersonLondon}`}
							data-testid="person"
							data-name={p.name}
							className="min-w-0"
						>
							<Card className="h-full">
								<CardContent>
									<div className="flex items-start gap-3">
										<span
											aria-hidden="true"
											className="grid size-10 shrink-0 place-items-center rounded-full bg-success-soft font-bold text-success"
										>
											{p.name.slice(0, 1).toUpperCase()}
										</span>
										<div className="min-w-0 flex-1">
											<h2 className="text-xl font-bold [overflow-wrap:anywhere]">
												{p.name}
											</h2>
											<p className="text-sm text-muted-foreground">
												owns {p.devices} device{p.devices === 1 ? "" : "s"},{" "}
												{p.authSub === null
													? "no account linked"
													: `signs in as ${accountName(accountList, p.authSub)}`}
											</p>
										</div>
										<DeleteButton person={p} />
									</div>
									<div className="mt-4">
										<PersonForm
											initial={fieldsOf(p)}
											action="Save"
											labelFor={p.name}
											accounts={accountList}
											people={peopleList}
											onSubmit={(fields) =>
												updatePerson({
													data: { id: p.id, ...fields },
													headers: writeHeaders(),
												})
											}
										/>
									</div>
								</CardContent>
							</Card>
						</li>
					))}
				</ul>
			) : (
				<EmptyState
					title="No people yet"
					text={
						<>
							Add the people in the household, or let them claim their devices.
						</>
					}
				/>
			)}
		</>
	);
}

/** An account's username, or the stored value when it has not signed in here. */
function accountName(accounts: AccountView[], sub: string): string {
	return accounts.find((a) => a.sub === sub)?.username ?? sub;
}

/**
 * The account picker: every account seen at sign-in by username, the ones
 * another person holds disabled, and the stored value even when no sign-in
 * here shows it (a dev user, or an account linked before).
 */
function AccountSelect({
	id,
	value,
	labelFor,
	accounts,
	people,
	onChange,
}: {
	id: string;
	value: string;
	labelFor: string;
	accounts: AccountView[];
	people: PersonView[];
	onChange: (sub: string) => void;
}) {
	const holder = new Map(
		people.flatMap((p) => (p.authSub === null ? [] : [[p.authSub, p.name]])),
	);
	const known = accounts.some((a) => a.sub === value);
	return (
		<NativeSelect
			id={id}
			aria-label={`Account of ${labelFor}`}
			value={value}
			onChange={(event) => onChange(event.target.value)}
		>
			<option value="">no account</option>
			{value !== "" && !known ? <option value={value}>{value}</option> : null}
			{accounts.map((a) => {
				const taken = holder.get(a.sub);
				const other = taken !== undefined && a.sub !== value;
				return (
					<option key={a.sub} value={a.sub} disabled={other}>
						{other ? `${a.username} (${taken})` : a.username}
					</option>
				);
			})}
		</NativeSelect>
	);
}

function PersonForm({
	initial,
	action,
	labelFor,
	accounts,
	people,
	onSubmit,
	resetOnSuccess = false,
}: {
	initial: PersonFields;
	action: string;
	labelFor: string;
	accounts: AccountView[];
	people: PersonView[];
	onSubmit: (fields: PersonFields) => Promise<unknown>;
	resetOnSuccess?: boolean;
}) {
	const queryClient = useQueryClient();
	const [fields, setFields] = useState(initial);
	const save = useMutation({
		mutationFn: () => onSubmit(fields),
		onSuccess: () => {
			if (resetOnSuccess) setFields(initial);
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	const ids = useId();
	const input = (key: keyof PersonFields, placeholder: string) => (
		<label
			htmlFor={`${ids}-${key}`}
			className="flex min-w-0 flex-col gap-1 text-sm font-bold"
		>
			{placeholder}
			<Input
				className="max-md:min-h-11"
				id={`${ids}-${key}`}
				aria-label={`${placeholder} of ${labelFor}`}
				placeholder={key === "name" ? "Name" : "person.name"}
				value={fields[key]}
				onChange={(event) =>
					setFields((f) => ({ ...f, [key]: event.target.value }))
				}
			/>
		</label>
	);
	const dirty = (Object.keys(fields) as (keyof PersonFields)[]).some(
		(k) => fields[k] !== initial[k],
	);
	return (
		<form
			className="grid gap-3 sm:grid-cols-2"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			{input("name", "Name")}
			<label
				htmlFor={`${ids}-account`}
				className="flex min-w-0 flex-col gap-1 text-sm font-bold"
			>
				Account
				<AccountSelect
					id={`${ids}-account`}
					value={fields.authSub}
					labelFor={labelFor}
					accounts={accounts}
					people={people}
					onChange={(sub) => setFields((f) => ({ ...f, authSub: sub }))}
				/>
			</label>
			{input("haPersonSofia", "HA person in Sofia")}
			{input("haPersonLondon", "HA person in London")}
			<div className="sm:col-span-2">
				<Button
					className="max-md:min-h-11"
					type="submit"
					size="sm"
					variant={action === "Save" ? "outline" : "default"}
					disabled={!dirty || fields.name.trim() === "" || save.isPending}
				>
					{action}
				</Button>
				<ErrorText error={save.error} />
			</div>
		</form>
	);
}

function DeleteButton({ person }: { person: PersonView }) {
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationFn: () =>
			deletePerson({ data: { id: person.id }, headers: writeHeaders() }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: deviceKeys.all }),
	});
	return (
		<div className="shrink-0">
			<Button
				size="sm"
				variant="ghost"
				className="text-destructive max-md:min-h-11"
				disabled={remove.isPending}
				onClick={() => {
					if (
						window.confirm(
							`Remove ${person.name}? Their devices become unowned.`,
						)
					)
						remove.mutate();
				}}
			>
				Remove
			</Button>
			<ErrorText error={remove.error} />
		</div>
	);
}
