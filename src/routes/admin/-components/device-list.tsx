import { cn, Input, NativeSelect, NativeSelectOption } from "@viktorbarzin/ui";
import type { ReactNode } from "react";
import { Icon } from "#/components/icon";
import { RoleBadge } from "#/components/role-badge";
import { StatusBadge } from "#/components/status-badge";
import { siteLabel } from "#/lib/access";
import type { KnownDeviceView, PersonView } from "#/lib/registry";
import { isRole, ROLES_BY_ACCESS } from "#/lib/roles";
import { formatEndDate, formatWhen, useTimeZone } from "#/lib/time-zone";
import {
	type DeviceFilters,
	groupByHouse,
	matchesDevice,
	wouldBlockTotal,
} from "./device-filter";

/** Search and filters over the device list: house, role, owner, unnamed only. */
export function DeviceFilterBar({
	filters,
	onChange,
	houses,
	people,
}: {
	filters: DeviceFilters;
	onChange: (next: DeviceFilters) => void;
	/** Site ids to offer, in order. */
	houses: readonly string[];
	people: PersonView[];
}) {
	const set = (patch: Partial<DeviceFilters>) =>
		onChange({ ...filters, ...patch });
	return (
		<div
			className="mb-4 grid grid-cols-2 gap-2.5 md:flex md:flex-wrap md:items-center"
			data-testid="device-filters"
		>
			<div className="relative col-span-2 md:min-w-64 md:flex-1">
				<label htmlFor="device-search" className="sr-only">
					Search devices
				</label>
				<Icon
					name="search"
					size={18}
					className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
				/>
				<Input
					id="device-search"
					type="search"
					className="pl-10"
					placeholder="Search by name, owner, MAC or address"
					value={filters.q}
					onChange={(event) => set({ q: event.target.value })}
				/>
			</div>
			<NativeSelect
				aria-label="House"
				className="w-full md:w-fit md:min-w-36"
				value={filters.house}
				onChange={(event) => set({ house: event.target.value })}
			>
				<NativeSelectOption value="">All houses</NativeSelectOption>
				{houses.map((h) => (
					<NativeSelectOption key={h} value={h}>
						{siteLabel(h)}
					</NativeSelectOption>
				))}
				<NativeSelectOption value="none">Not seen yet</NativeSelectOption>
			</NativeSelect>
			<NativeSelect
				aria-label="Role"
				className="w-full md:w-fit md:min-w-32"
				value={filters.role}
				onChange={(event) => {
					const v = event.target.value;
					set({ role: v === "guest" || isRole(v) ? v : "" });
				}}
			>
				<NativeSelectOption value="">All roles</NativeSelectOption>
				{ROLES_BY_ACCESS.map((r) => (
					<NativeSelectOption key={r} value={r}>
						{r}
					</NativeSelectOption>
				))}
			</NativeSelect>
			<NativeSelect
				aria-label="Owner"
				className="w-full md:w-fit md:min-w-36"
				value={filters.owner}
				onChange={(event) => set({ owner: event.target.value })}
			>
				<NativeSelectOption value="">Any owner</NativeSelectOption>
				{people.map((p) => (
					<NativeSelectOption key={p.id} value={p.id}>
						{p.name}
					</NativeSelectOption>
				))}
				<NativeSelectOption value="none">No owner</NativeSelectOption>
			</NativeSelect>
			<label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[10px] border border-input bg-card px-3.5 font-semibold">
				<input
					type="checkbox"
					className="size-[18px] accent-primary"
					checked={filters.unnamedOnly}
					onChange={(event) => set({ unnamedOnly: event.target.checked })}
				/>
				Unnamed only
			</label>
		</div>
	);
}

function RowFlags({
	device,
	timeZone,
}: {
	device: KnownDeviceView;
	timeZone: string;
}) {
	const blocked = wouldBlockTotal(device);
	if (device.roleEndsAt === null && !device.openRequest && blocked === 0)
		return null;
	return (
		<span className="flex flex-wrap justify-end gap-1">
			{device.roleEndsAt !== null ? (
				<StatusBadge
					tone="warning"
					className="text-xs"
					data-testid="flag-temporary"
				>
					until {formatEndDate(device.roleEndsAt, timeZone)}
				</StatusBadge>
			) : null}
			{device.openRequest ? (
				<StatusBadge tone="info" className="text-xs" data-testid="flag-request">
					Request
				</StatusBadge>
			) : null}
			{blocked > 0 ? (
				<StatusBadge
					tone="warning"
					className="text-xs"
					title="Connections its role would block"
					data-testid="flag-would-block"
				>
					would block {blocked}
				</StatusBadge>
			) : null}
		</span>
	);
}

function rowMeta(d: KnownDeviceView, timeZone: string): string {
	const seen =
		d.lastSeenAt === null
			? "not seen yet"
			: `seen ${formatWhen(d.lastSeenAt, timeZone)}`;
	if (d.name === null) {
		const host = d.sightings.find((s) => s.hostname)?.hostname;
		const owner = d.owner ? `${d.owner.name}, ` : "";
		return `${owner}${host ? `"${host}", ` : ""}${d.macs[0]?.mac ?? ""}, ${seen}`;
	}
	return `${d.owner?.name ?? "No owner"}, ${seen}`;
}

/**
 * Every Known device, grouped by the house it was seen at last (mock D "All
 * devices"). A row shows the name, owner, role and flags for a temporary
 * role, an open request and would-block counts; picking it selects it.
 * `detail` renders under the selected row (the phone layout).
 */
export function DeviceList({
	devices,
	selectedId,
	onSelect,
	filters,
	siteOrder,
	detail,
}: {
	devices: KnownDeviceView[];
	selectedId: string | null;
	onSelect: (id: string | null) => void;
	filters: DeviceFilters;
	siteOrder: readonly string[];
	detail?: ReactNode;
}) {
	const timeZone = useTimeZone();
	const shown = devices.filter((d) => matchesDevice(d, filters));
	const groups = groupByHouse(shown, siteOrder);
	return (
		<div
			data-testid="devices"
			className="min-w-0 overflow-hidden rounded-xl border bg-card"
		>
			{groups.length === 0 ? (
				<p className="px-4 py-6 text-[15px] text-muted-foreground">
					No device matches. Clear a filter to see more.
				</p>
			) : (
				groups.map((g) => (
					<section
						key={g.site ?? "none"}
						data-testid="house-group"
						data-site={g.site ?? "none"}
						aria-label={g.label}
					>
						<h2 className="flex justify-between border-t bg-muted px-4 py-2 text-sm font-bold text-muted-foreground first:border-t-0">
							<span>{g.label}</span>
							<span>{g.devices.length}</span>
						</h2>
						<ul>
							{g.devices.map((d) => {
								const selected = d.id === selectedId;
								return (
									<li
										key={d.id}
										data-testid="device-row"
										data-device-id={d.id}
										data-mac={d.macs[0]?.mac ?? d.id}
										className="border-t"
									>
										<button
											type="button"
											aria-expanded={selected}
											onClick={() => onSelect(selected ? null : d.id)}
											className={cn(
												"grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-2.5 gap-y-0.5 px-4 py-3 text-left hover:bg-accent",
												selected &&
													"bg-muted shadow-[inset_3px_0_0_var(--primary)] hover:bg-muted",
											)}
										>
											<span
												className="font-bold [overflow-wrap:anywhere]"
												data-testid="row-title"
											>
												{d.name ?? "Unnamed device"}
											</span>
											<span className="row-span-2 flex flex-col items-end gap-1">
												<RoleBadge role={d.role} />
												<RowFlags device={d} timeZone={timeZone} />
											</span>
											<span className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
												{rowMeta(d, timeZone)}
											</span>
										</button>
										{selected && detail ? (
											<div className="border-t bg-background p-2.5">
												{detail}
											</div>
										) : null}
									</li>
								);
							})}
						</ul>
					</section>
				))
			)}
		</div>
	);
}
