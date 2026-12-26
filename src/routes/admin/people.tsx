import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useRealtimeInvalidation } from "@viktorbarzin/realtime/react";
import { useState } from "react";

import { app } from "#/app.config";
import { AdminError } from "#/components/admin-nav";
import { ErrorText, writeHeaders } from "#/components/registry";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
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
		return { status };
	},
	component: PeoplePage,
	errorComponent: ({ error }) => <AdminError title="People" error={error} />,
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
	const { status } = Route.useLoaderData();
	const queryClient = useQueryClient();
	useRealtimeInvalidation({ queryClient, enabled: status.realtime });
	const people = useQuery({
		queryKey: deviceKeys.people,
		queryFn: () => listPeople(),
		refetchInterval: status.realtime ? false : app.pollMs,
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
		<main className="mx-auto flex max-w-5xl flex-col gap-4 p-4 sm:p-6">
			<h1 className="text-2xl font-semibold">People</h1>
			<p className="text-sm text-muted-foreground">
				The household people who can own devices. Someone who claims a device,
				or gives one their role, becomes a new person under their username
				unless their account is already linked to a person here. So link an
				account before its owner uses the device page. An account is listed once
				it has signed in to this app. Home Assistant persons are the person.*
				ids at each house.
			</p>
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
			{peopleList.length > 0 ? (
				<ul className="flex flex-col gap-3" data-testid="people">
					{peopleList.map((p) => (
						<li
							key={`${p.id}-${p.name}-${p.authSub}-${p.haPersonSofia}-${p.haPersonLondon}`}
							className="flex flex-col gap-2 rounded-md border p-3"
							data-testid="person"
							data-name={p.name}
						>
							<div className="text-sm">
								<span className="font-medium">{p.name}</span>
								<span className="text-muted-foreground">
									{" "}
									owns {p.devices} device{p.devices === 1 ? "" : "s"},{" "}
									{p.authSub === null
										? "no account linked"
										: `signs in as ${accountName(accountList, p.authSub)}`}
								</span>
							</div>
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
							<DeleteButton person={p} />
						</li>
					))}
				</ul>
			) : (
				<p className="text-muted-foreground">No people yet.</p>
			)}
		</main>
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
	value,
	labelFor,
	accounts,
	people,
	onChange,
}: {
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
		<select
			aria-label={`Account of ${labelFor}`}
			className="h-8 w-44 rounded-md border bg-background px-2 text-xs"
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
		</select>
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
	const input = (key: keyof PersonFields, placeholder: string) => (
		<Input
			aria-label={`${placeholder} of ${labelFor}`}
			className="h-8 w-44 text-xs"
			placeholder={placeholder}
			value={fields[key]}
			onChange={(event) =>
				setFields((f) => ({ ...f, [key]: event.target.value }))
			}
		/>
	);
	const dirty = (Object.keys(fields) as (keyof PersonFields)[]).some(
		(k) => fields[k] !== initial[k],
	);
	return (
		<form
			className="flex flex-wrap items-center gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			{input("name", "Name")}
			<AccountSelect
				value={fields.authSub}
				labelFor={labelFor}
				accounts={accounts}
				people={people}
				onChange={(sub) => setFields((f) => ({ ...f, authSub: sub }))}
			/>
			{input("haPersonSofia", "HA person in Sofia")}
			{input("haPersonLondon", "HA person in London")}
			<Button
				type="submit"
				size="sm"
				variant="outline"
				disabled={!dirty || fields.name.trim() === "" || save.isPending}
			>
				{action}
			</Button>
			<div className="w-full">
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
		<div>
			<Button
				size="xs"
				variant="ghost"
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
