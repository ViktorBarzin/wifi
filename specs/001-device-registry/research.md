# Research: Device registry for all sites

Facts were read live on 2026-12-26 from the four site routers (read-only SSH), the infra and wifi repos and the homelab memory store. Two blind challengers then tried to disprove the first draft, and their verified findings are folded in below (marked **[challenge]**). Each decision cites the spec IDs it serves.

## R1. Router agent: one shell script, per-site settings

- **Decision**: Rewrite `scripts/london-flint/london-roles.sh` as one site-agnostic busybox `sh` agent, `site-agent`. A per-site `/etc/site-agent.conf` sets the site, the egress match, the firewall backend, the poll style and whether the site runs presence.
- **Install**: each site's `provision.sh` installs it as a procd service. Its files go in `/etc/sysupgrade.conf`, and the provision run restores the boot link after a firmware upgrade.
- **Rationale**: All four routers have busybox, curl and uci. procd survives `network restart`, which kills `nohup` children (memory #688).
- **Per-site settings**:

  | Site       | Firewall     | MAC match                                                                                 | Egress to homelab                                                                        | Poll                        | Connection flush                    |
  | ---------- | ------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------- | ----------------------------------- |
  | Sofia      | fw3 iptables | ipset hash:mac                                                                            | `-o br-lan -d <homelab and site nets>` in `forwarding_lan_rule` (transit link on br-lan) | long-poll                   | conntrack                           |
  | London     | fw3 iptables | ipset hash:mac                                                                            | `-o wgclient1`                                                                           | long-poll                   | conntrack                           |
  | Valchedrym | fw3 iptables | `-m mac` rules (no ipset)                                                                 | `-o WG`                                                                                  | 60 s poll, no resident curl | conntrack from opkg, on the extroot |
  | Mladost 3  | fw4 nft      | nft `ether_addr` sets declared in a `table-post` include, written out with their elements | `oifname "wg0"`, `chain-pre/forward_lan` include                                         | 60 s poll                   | conntrack from opkg                 |

- **Firewall reloads [challenge]**:
  - GL reloads the firewall on every WAN lease renewal, and fw4 rebuilds include-declared sets on reload.
  - So the rules are re-created by a firewall include, `firewall.site-agent` on fw3 and the `table-post` file on fw4, from the agent's last applied state on disk. The agent does not install them itself.
  - The include adds the jump only while the agent's pid is alive, which also fixes London's triple `london_roles` jump.
- **Offload [challenge]**: `nf_flow_table` and `mtkhnat` can carry established flows past FORWARD. A role change flushes the device's conntrack entries, and quickstart row 7 tests a long offloaded flow at Sofia.
- **Valchedrym [challenge]**:
  - It runs from a USB extroot and has about 6.7 MB free. fail2ban (about 15 MB) is the likely victim of an out-of-memory kill.
  - Measure the agent's peak memory on the router before installing it, and alert on fail2ban not running there.
  - Mladost 3's agent keeps a copy of its last state in `/tmp` and tolerates the extroot vanishing.
- **Alternatives considered**: An in-cluster pusher over SSH, rejected because it is slow and fails with the tunnel. Separate agents per site, rejected because the contract would drift.

## R2. Fail open on the main LAN, guest networks stay closed

- **Decision**:
  - With no live agent there is no jump, so the main LAN gets no role enforcement (`role.agent-down-fails-open`).
  - Every guest network has its own static rule, written by `provision.sh` and independent of the agent, that rejects guest → tunnel and homelab except the sign-in page (`role.guest-network-closed`). Today that is London `192.168.9.0/24` and Sofia `br-guest`. **[challenge]** London's guest zone forwards into `wgclient1` with only the `london_roles` jump in the way.
  - A site whose last sync is older than 10 minutes is flagged, and the alert `SiteAgentSyncStale` replaces `LondonRoleSyncStale`.
- **Rationale**: A GL firmware upgrade drops `/etc/rc.d` links and opkg packages (memory #19457). Once that left London in enforce mode with empty sets and cut access.

## R3. Two-way reservation sync keyed by MAC

- **Decision**:
  - Each cycle the agent reads every `dhcp` `host` section whose IP is in the main LAN, in any section name, and reports `host <mac>[,<mac>] <ip> <name|->`. A failed `uci` read sends no host report at all.
  - The registry compares three sets per MAC: the router's, the last synced one (`sites.last_router_set`) and its own desired one. A change only on the router side is imported, a delete included. A change on both sides keeps the registry's version and records a conflict. An address another Known device holds is refused. Switching a site to manage sets the last synced set to what the registry reserves there, so the next managed report imports every router edit made while it was observed, and the first one imports every section.
  - A report that drops more than 5 reservations or more than 20% at once is held as a conflict and not imported (`sync.no-mass-delete`).
- **Writing [challenge]**:
  - The agent writes a reservation by **editing the existing section that holds that MAC**, whatever its name (`sofia_h_*`, `lr_*`, GL's anonymous ones). It creates `dr_<mac hex>` only for a MAC that has no section.
  - A `host` line carries every MAC of one address (`host <mac>[,<mac>...] <ip> <name|->`). The agent sets the section that holds any of them to exactly those MACs, so a section with two MACs stays one section and the agent never splits it. A MAC the registry dropped from the set it last applied is removed from its section, and a section left empty is dropped; a MAC the registry never sent is never touched.
  - Before reloading dnsmasq it renders the config and runs `dnsmasq --test`. If the test fails it rolls the uci changes back and reports the error (`sync.never-breaks-dhcp`). dnsmasq 2.85 refuses two `dhcp-host` entries for one IP even with the same MAC (checked on the Sofia router).
- **Per MAC [challenge]**: Reservations are per MAC per site (`reservation.one-per-mac-per-site`), and each address belongs to one Known device: two MACs of one device may share it, as Sofia's `.12` ND8006, `.19` sony-tv-hol and `.205` anca-mba sections do. rpi-sofia has `.10` on Ethernet and `.16` on Wi-Fi, both live, and the Vermont route uses `.10`: two reservations of one device.
- **Names [challenge]**: Sofia has `wlan0` ×6, `network-device` ×6, and `espressif`, `TY-WR` and `rpi-sofia` ×2 each. Shared or generic names (the importer's `GENERIC_NAMES`) are not imported as device names (`sync.import-names`). Such devices still keep their reservations, and retention never deletes a device that holds one.
- **Out of scope**: sections pointing outside the main LAN (Sofia `.11.205` and `.11.9`) are left alone.
- **Rationale**: GL's UI (`gl/vlan_subnet.lua`, `add_static_bind`) deletes every host section with the same MAC or IP and adds an anonymous section, so only the MAC carries meaning.

## R4. Names reach DNS through phpipam-import

- **Decision**:
  - phpipam-import reads `GET /api/registry/names` and publishes each registry name once, at its last-seen site, with A and PTR records, as the registry holds it, with no site suffix added. This covers Sofia (`name.sofia-forward-records`).
  - A name already used in the zone by another writer is refused when it is written in the registry. The registry asks Technitium, and also checks a reserved list (`wpad`, `localhost`, infra host names) (`name.unique`).
  - Hand rows keep winning in the importer.
  - The importer stays the only writer of these records.
- **Latency [challenge]**: the importer runs every 30 minutes, with a TTL of 300 s. Handling registry names in one pass, not per site, removes the two-run delay. One hour is the honest bound (`name.resolves-last-seen`, `outcome.name-follows-in-1h`).
- **Migration [challenge]**: 8 of the 16 London names end in `-london`. All 8 are London-only devices, and about 15 infra consumers use those names, so every name moves unchanged (`migrate.london-data`, `name.no-site-suffix`).
- **Alternatives considered**: The registry writes Technitium directly. Rejected, because the importer owns the PTR zones exactly (`sync_ptrs`), so a second writer's records would be deleted.

## R5. Tailnet roles added through a registry-pushed Headscale policy

- **Decision**:
  - Headscale 0.29.9 switches to policy mode `database`.
  - Terraform keeps the base policy (`stacks/headscale/acl.hujson`), writes it to Vault `secret/headscale` `base_policy`, and in the **same apply** loads it with `headscale policy set` so there is never a moment with no policy. **[challenge]** In database mode, no stored policy means everything is allowed.
  - The registry adds a `hosts` alias per linked node and a grant per role, runs the check, and sets the result through the API.
  - Per-user grants stay as the floor, and a role adds to them (`role.tailnet`). **[challenge]** Tailnet ACLs are a union of allows, and `group:admin` already reaches `0.0.0.0/0`. Viktor chose "role adds on top" on 2026-12-26.
- **Keeping it current**:
  - The registry re-pushes when the Vault base changes.
  - The Headscale API key gets a long expiry. Alerts fire on key expiry within 14 days and on a policy push older than 1 hour that is still marked dirty.
  - API keys are all-access in 0.29.9, so the key lives only in the registry's Secret.
- **Rationale**: A tagged node stops being user-owned in 0.29, which breaks the user rules. Off-site, OPNsense source-NATs tailnet traffic.
- **Linked nodes**: when a phone re-registers, its node id changes. The registry flags a linked node that has disappeared, so the link can be renewed.

## R6. Presence from the site routers, over Mosquitto on the router

- **Decision**, following Viktor's direction on 2026-12-26 to use the OpenWrt routers more:
  - At Sofia and London, `site-agent` works out presence from the router's own data: the Wi-Fi association lists (`iwinfo <iface> assoclist`), plus `ip neigh` for wired devices.
  - It publishes to a Mosquitto running **on that router** (`mosquitto-nossl` from the GL feed; the London Flint has 376 MB free).
  - The registry tells each agent which MACs belong to which owned Known device, in `own` lines of the router contract. The agent publishes one retained MQTT discovery `device_tracker` per owned device, with state `home` or `not_home` (`presence.home-at-house`). It keeps working from its last list while the registry or the tunnel is down (`presence.local`).
- **Wiring**:
  - ha-london adds an MQTT integration pointing at the London router's broker.
  - ha-sofia keeps its own broker, which carries the Paradox alarms. The Sofia router's Mosquitto bridges **out only** its tracker topics (`homeassistant/device_tracker/kd_+/config` and `devices/#`) to ha-sofia's broker, as a dedicated user. That user is added in the Mosquitto add-on's logins, a small change on Emil's system that he needs to know about.
  - Nothing subscribes to the alarm topics, and no MQTT crosses the tunnel.
- **Brokers**: each router's Mosquitto listens only on the router's LAN address, with a password file.
- **Rationale**: "home" is the only state that counts for a person entity, so each Home Assistant needs its own house's trackers. **[challenge]** The shared ha-sofia broker would have exposed the alarm topics to London.
- **Alternatives considered**:
  - The registry publishes to ha-sofia's broker, rejected because of the alarm exposure and the dependence on the tunnel.
  - Home Assistant's OpenWrt integration, rejected because it tracks per MAC and goes stale on a MAC change.
  - A cluster broker, rejected because each Home Assistant takes one broker.

## R7. Security logs resolve through a ClickHouse dictionary

- **Decision**:
  - The registry serves `GET /api/registry/macs.tsv`. A ClickHouse dictionary `devices_by_mac`, with an HTTP source and a 5-minute lifetime, reads it.
  - The bearer token comes from a **named collection** that a Secret loads, not from the DDL. **[challenge]** The infra repo is public.
  - Only tables that record a MAC can use it, which today means `netsec.london_*` (`logs.resolve-at-query`).
- **Network**:
  - The NetworkPolicy in `wifi` admits the `phpipam` and `claude-sessions` namespaces on port 3000.
  - nginx on `10.0.20.215` and the Traefik ingress both deny `/api/registry/` (`consumer.cluster-only`). **[challenge]** Today the NetworkPolicy blocks both consumers, and nginx would expose the paths to every site.

## R8. Merge suggestions

- **Decision**: Suggestions come from three kinds of evidence:
  - the same announced hostname, ignoring generic names;
  - the same Home Assistant model by MAC, through the websocket `config/device_registry/list` with the tokens phpipam-import uses;
  - an owned device of the same model that has not been seen since the new MAC appeared, at the same site.
- **Merge rules [challenge]**:
  - A non-admin merge keeps a role only when both devices had the same role (`merge.no-role-gain`).
  - Claiming is allowed only on a device with no role or the claimer's own role (`edit.claim-unowned`). Without these rules, claiming the shared projector and merging a phone into it would give the phone `media`.

## R9. Rename without moving data

- **Decision**:
  - In `stacks/wifi`, set `host = "devices.viktorbarzin.me"` and `extra_public_origins = ["https://wifi.viktorbarzin.me"]`, and keep `name = "wifi"`. The database, Vault role and Authentik slug then stay as they are.
  - nginx serves both names. It redirects browser paths to the new name, and `/api/router/*` answers on both.
  - Each agent moves to the new name when its site is provisioned.

## R10. Router API: format 3, per-site tokens, one role table

- **Decision**:
  - Add `format=3`. `format=2` stays as it is until London runs `site-agent`.
  - Each site has its own token, `router_token_<site>` in Vault `secret/wifi`.
  - The response carries the whole role table, including the `all` lines that every device reaches (`role.everyone-reaches`): the sign-in page `10.0.20.215:443`, syslog `10.0.20.208:514` and Traefik `10.0.20.203:443`. Viktor chose to add Traefik on 2026-12-26, because Sofia's split-horizon DNS points web services there. No address is hard-coded in the agent. **[challenge]**
  - The report carries the site's DHCP pool, so the registry can pick addresses outside it (`reservation.outside-pool`).
- **Contract**: `contracts/router-api.md`.

## R11. Log mode counts, it does not sample

- **Decision**: In log mode the agent counts would-block connections per MAC, destination and port, with no rate limit. Sofia and London use an ipset with counters and timeouts; Valchedrym and Mladost 3 use a per-rule counter, or an nft dynamic set. It reports the counts every 5 minutes (`role.log-would-block`). **[challenge]** The LOG target that London uses today is limited to 20 per minute, so it under-reports what enforce would cut.
- **Known gaps before Sofia enforces**:
  - ha-sofia also uses `10.0.20.201:53` and `10.0.20.100:30091`, and polls Valchedrym :10000.
  - Role grants change at every site at once (`role.same-everywhere`), so Viktor reviews each grant change against London too.

## R12. Limits stated, not fixed

Device roles rest on MACs that anyone on a main LAN can copy. At Sofia, a device can also route straight to OPNsense on the transit link and skip the home router's check (ADR-0049). Viktor accepted this on 2026-12-26: roles keep household devices in their lane, and the server firewall and each service's sign-in stay the boundary.
