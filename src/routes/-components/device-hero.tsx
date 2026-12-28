import type { ReactNode } from "react";

import { HouseArt } from "#/components/house-art";
import { Icon, type IconName } from "#/components/icon";
import { deviceTitle } from "#/components/registry";
import { RoleBadge } from "#/components/role-badge";
import { TemporaryRole } from "#/components/temporary-role";
import { siteLabel } from "#/lib/access";
import type { ThisDeviceView } from "#/lib/registry";

function Fact({ icon, children }: { icon: IconName; children: ReactNode }) {
	return (
		<span className="inline-flex items-center gap-1.5">
			<Icon name={icon} size={18} className="text-muted-foreground" />
			{children}
		</span>
	);
}

/**
 * The This device banner from design mock A: the device's name in large
 * serif type with its role, its house, network and owner, and the drawn
 * house on the right (under the text on a phone).
 */
export function DeviceHero({
	here,
	network,
}: {
	here: ThisDeviceView;
	/** The network's name ("Home Wi-Fi"), else its address. */
	network: string;
}) {
	const device = here.device;
	const seen = device.sightings.find(
		(s) => s.mac === here.mac && s.site === here.site,
	);
	const calls =
		seen?.hostname && seen.hostname !== device.name ? seen.hostname : null;
	return (
		<section
			data-testid="this-device"
			className="relative overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10"
		>
			<div className="relative z-10 flex flex-col gap-4 px-5 pt-6 pb-2 md:max-w-[62%] md:px-10 md:py-10">
				<span className="inline-flex items-center gap-2 text-sm font-bold tracking-[0.1em] text-muted-foreground uppercase">
					<Icon name="tablet" size={20} />
					This device
				</span>
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
					<h1
						data-testid="device-name"
						className="font-heading text-4xl leading-none font-semibold tracking-tight [overflow-wrap:anywhere] md:text-5xl"
					>
						{deviceTitle(device)}
					</h1>
					<span data-testid="device-role">
						<RoleBadge role={device.role} size="md" />
					</span>
				</div>
				{device.roleEndsAt !== null ? (
					<p className="text-[15px] font-semibold">
						<TemporaryRole
							role={device.role}
							endsAt={device.roleEndsAt}
							fallback={device.roleFallback}
						/>
					</p>
				) : null}
				<div className="flex flex-wrap gap-x-5 gap-y-2 text-[15px]">
					<Fact icon="home">
						<span data-testid="device-site">{siteLabel(here.site)}</span>
					</Fact>
					<Fact icon="wifi">
						<span data-testid="device-network">{network}</span>
					</Fact>
					<Fact icon="user">
						<span>
							Owner:{" "}
							<span data-testid="device-owner">
								{device.owner?.name ?? "nobody"}
							</span>
						</span>
					</Fact>
				</div>
				<p className="font-mono text-xs text-muted-foreground">
					{here.mac}
					{calls ? (
						<span data-testid="device-calls" className="font-sans">
							{" "}
							calls itself {calls}
						</span>
					) : null}
				</p>
			</div>
			<HouseArt
				variant="hero"
				className="right-0 bottom-0 aspect-[580/240] max-md:-mt-6 max-md:w-full md:absolute md:h-full"
			/>
		</section>
	);
}
