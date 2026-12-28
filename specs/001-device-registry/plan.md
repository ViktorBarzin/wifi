# Implementation Plan: Device registry for all sites

**Branch**: `wizard/device-registry-spec` | **Date**: 2026-12-26 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/001-device-registry/spec.md`; decisions in infra ADR-0059.

## Summary

The wifi app becomes the Device registry and is renamed `devices.viktorbarzin.me`.

- **Data**: Known devices own many MACs. Sightings, Site reservations, merges and conflicts live in Postgres (`data-model.md`).
- **Routers**: one busybox agent, `site-agent`, replaces `london-roles` and runs on all four site routers. It long-polls or polls the registry, applies reservations by editing the section that holds each MAC (behind `dnsmasq --test`) and per-MAC role rules on the path to the homelab, and reports leases, every router-side reservation and unsampled log-mode counts back (`contracts/router-api.md`). At Sofia and London it also works out presence and publishes it to a Mosquitto on the router.
- **Consumers**: phpipam-import publishes names to DNS, a ClickHouse dictionary labels London netsec rows, and the registry pushes a Headscale policy in which roles add to each user's grants (`contracts/consumers.md`).
- **Self-service (phase 3)**: people ask for a role for a device (Role requests with optional end dates), admins decide by email link, a 60 s loop ends temporary roles, and every page explains what a role reaches and each site's networks, read from phpIPAM. The whole UI moves to one design, mock A's look with mock D's screens (R13 to R17).
- **Research**: `research.md` R1 to R17. Two blind challengers attacked the first draft on 2026-12-26; their verified findings changed R1 to R11, and Viktor settled four of them (tailnet roles add on top, presence on the routers, Traefik reachable by everyone, roles are not a hard boundary).

## Technical Context

**Language/Version**: TypeScript on Bun (app); busybox `sh` (agent); Python 3 (phpipam-import); HCL (infra)

**Primary Dependencies**:

- App: TanStack Start, Drizzle, `@viktorbarzin/*`, plus an MQTT client (`mqtt` on npm; check its current API with context7 at build) and `nodemailer` for email (R15).
- Routers: curl, uci, iptables/ipset or nft, conntrack, dnsmasq; `mosquitto-nossl` and `iwinfo` at Sofia and London.

**Storage**: Postgres `wifi` database on the shared CNPG, additive migrations

**Testing**:

- App: `bun test ./src` and Playwright e2e with real Postgres and mock Authentik.
- Agent: a shell test harness with a fake uci/iptables root and a stub server (infra).
- Importer: `test_phpipam_import.py`.

**Target Platform**: the homelab cluster through infra `stacks/wifi`; GL.iNet 4.x (Sofia, London) and OpenWrt 21.02/23.05 (Valchedrym, Mladost 3)

**Project Type**: web service + router agent + infra integrations

**Performance Goals**:

- A role change applies within 5 min (`outcome.role-applies-in-5min`).
- A name follows within 1 h (`outcome.name-follows-in-1h`).

**Constraints**:

- Valchedrym has about 7 MB of free RAM, so the agent keeps no resident processes beyond itself.
- Mladost 3's extroot may vanish.
- A GL firmware upgrade drops boot links.
- Main LANs fail open without the agent; guest networks stay closed by a static rule (R2).
- A reservation change never stops dnsmasq (R3).
- Switching Headscale's policy mode never leaves a moment with no policy (R5).

**Scale/Scope**: 4 sites; about 150 MACs today; under 10 household people

## Constitution Check

_GATE: Must pass before Phase 0 research. Re-check after Phase 1 design._

| Principle                                       | Status                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every device is a guest until it has a role     | Kept. A Known device with a null role is a guest at every site and on the tailnet.                                                                                                                                                                                                                                                                                                    |
| The router's firewall is the truth              | Kept and widened. Each site router's agent rules are the truth for that site. `ROLE_ACCESS`, `EVERYONE_REACHES` and the `all`/`role` lines come from one table in `src/lib/roles.ts`, so the agent hard-codes no address. **Amend** the principle's wording from "the London router" to "each site router and the tailnet policy".                                                    |
| The router API is a versioned text contract     | Kept. `format=3` is new; `format=2` is unchanged until London moves.                                                                                                                                                                                                                                                                                                                  |
| A role write and its notice are one transaction | Kept. Every write bumps the affected sites' `version` and NOTIFYs in one transaction.                                                                                                                                                                                                                                                                                                 |
| People set only their own device                | Kept. Self-service now works at every site (`edit.own-role-self-service`). Renaming and merging their own devices is added for owners (`edit.owner-names-merges`), and a merge can never raise a role (`merge.no-role-gain`). Phase 3 lets people ask for any role, which an admin decides (`request.*`); asking changes nothing until then. **Amend** the principle to include both. |
| Infra path only                                 | Kept. The registry stays on infra `stacks/wifi`.                                                                                                                                                                                                                                                                                                                                      |

Gate: pass, with two wording amendments, bumping the constitution to 1.1.0 in the first build commit. Post-design re-check: pass.

## Delivery order

**Phase 1** (Viktor's go, 2026-12-26) is steps 1, 2, 5 and 7, with Sofia observed only: its agent reports sightings and runs presence, and writes no reservations or firewall rules. **Phase 2** is steps 3, 4, 6, 8 and 9. **Phase 3** (Viktor's go, 2026-12-28) is step 11, landed as one change.

Each step leaves every site working and can be checked on its own (quickstart rows in brackets).

1. **Registry core.** Migrations, the London migration, merge and suggestion logic, the UI for devices, people, merges, conflicts and site status. `format=2` still serves London from the new tables. [1]
2. **site-agent at London.** `format=3` with London in enforce mode, replacing `london-roles`. The firewall include rebuilds from the state file, which also fixes the triple `london_roles` jump. The static guest-network rule goes in first. [3, 7, 8, 8b, 8c, 8d]
3. **Sofia in log mode.** The agent, two-way sync importing the 53 reservations, the transit-link hook. A router section with two MACs stays one reservation of one device: migration 0009 makes an address belong to one Known device rather than one MAC. [3, 4, 5]
4. **Valchedrym and Mladost 3 in log mode.** First measure the agent's peak memory on Valchedrym and add the fail2ban alert. Then the 60 s poller, the iptables `-m mac` backend, the nft `table-post` backend, and conntrack installed. [5]
5. **Names to DNS.** The importer reads `/api/registry/names` and writes the Sofia forward records. Names keep the form a person gave them, `-london` included. [2]
6. **Rename.** `devices.viktorbarzin.me` with the redirect, and the agents' URL. [11]
7. **Presence and logs.** Mosquitto on the London and Sofia routers, the agent's presence loop, ha-london's MQTT integration, and the Sofia bridge user on ha-sofia's broker (tell Emil first). Then the ClickHouse dictionary with its named collection, and the NetworkPolicy and `/api/registry/` deny. [9, 10, 10b]
8. **Tailnet.** In one apply: Headscale switches to database policy mode (`HEADSCALE_POLICY_MODE=database`), the init container `policy-seed` loads the base policy with `headscale policy set` when the database holds none, and Terraform copies the base to Vault. The `stacks/vault` `ci` and `terraform_state` policies get `secret/headscale` first. Then the registry push (`src/lib/tailnet-policy.ts`, `src/server/tailnet.server.ts`): every 60 s it builds the policy, runs Headscale's check, sets it when it differs from the live one, and puts back any out-of-band change. A refused check is shown on `/admin`. `TAILNET_PUSH` turns it on. Alerts: `HeadscalePolicyPushStale`, `HeadscalePolicyPushFailing`, `HeadscalePolicyDrift`, `HeadscaleApiKeyExpiring`, and `TailscaleProbeReachesApiServer` from the tailnet probe node. [7]
9. **Enforce per site.** Viktor reviews each site's would-block counts, covering ha-sofia's flows (R11), then switches Sofia, then Valchedrym and Mladost 3. [6]
10. **Open ports.** Added by Viktor on 2026-12-26, built before step 3. A background loop in the app checks each recently seen device's address on the listed ports every 6 hours, one connection at a time, and the admin device list shows the results as links (`ports.*`). Nothing changes on the routers.
11. **Self-service and redesign.** In infra first: phpipam-import's `registry_kind` per network and custom field, the `wifi` API app with its generated key, and the wifi stack's ExternalSecrets for that key and the SMTP password, `ADMIN_EMAILS`, the SMTP env and the new loops' flags. Then the app: migration 0011 (`role_requests`, the two `known_devices` columns, `site_networks`, `network_sync`), the request and decision server functions, the expiry loop, the network read loop, email, and every route in the new design. [14 to 18]

## Project Structure

### Documentation (this feature)

```text
specs/001-device-registry/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── router-api.md
│   └── consumers.md
└── checklists/requirements.md
```

### Source Code

```text
wifi repo
src/server/db/schema.server.ts       # new tables (data-model.md)
drizzle/0006_*.sql …                 # additive migrations, London data move
src/server/registry.server.ts        # Known devices, sightings, reservations, merges, retention
src/server/sync.server.ts            # two-way reservation comparison (R3)
src/server/router.server.ts          # format=3 beside format=2
src/server/consumers.server.ts       # names, macs.tsv
src/lib/tailnet-policy.ts            # the tailnet policy: base + kd- hosts + a grant per ROLE_GRANTS row
src/server/tailnet.server.ts         # the Headscale policy push every 60 s: check, set, drift restore (tailnet_sync)
src/server/ports.server.ts           # open-port checks every 6 h (ports.*)
src/lib/roles.ts                     # one role table: ROLE_ACCESS + router grant lines; what a role reaches by name
src/lib/access.ts                    # which roles reach which network, from ROLE_GRANTS and site_networks (access.*)
src/server/requests.server.ts        # Role requests: ask, replace, decide, newcomer approval (request.*)
src/server/role-expiry.server.ts     # 60 s loop ending temporary roles (role.end-date)
src/server/networks.server.ts        # hourly phpIPAM read into site_networks (access.networks-from-inventory)
src/server/mail.server.ts            # nodemailer, admin and requester emails (request.email-*)
src/routes/request.tsx, src/routes/access.tsx, src/routes/devices.tsx   # ask, roles and networks, my devices
src/routes/admin/*                   # devices, requests, people, merges, conflicts, sites
src/routes/index.tsx                 # this device, any site; claim, own role, rename
e2e/                                 # acceptance scenarios by spec ID

infra repo
scripts/site-agent/site-agent.sh     # replaces scripts/london-flint/london-roles.sh; presence loop at Sofia and London
scripts/site-agent/firewall.include  # rebuilds rules and sets from the state file on every reload
scripts/site-agent/test.sh           # fake-root harness
scripts/{sofia-flint,london-flint,valchedrym-openwrt,mladost3-openwrt}/provision.sh   # install, conf, sysupgrade.conf
stacks/wifi/main.tf                  # host, extra origin, per-site tokens, consumer tokens, nginx redirect and /api/registry/ deny, NetworkPolicy namespaces, Headscale key, base policy and TAILNET_PUSH
stacks/phpipam/files/phpipam_import.py   # registry names source; registry_kind per network and the wifi API app (R16)
stacks/phpipam/main.tf               # generated key generated/phpipam/api-wifi
stacks/headscale/                    # policy mode database, policy-seed init container, base policy copied to Vault, probe of the API server
stacks/vault/                        # ci and terraform_state policies may write secret/headscale
stacks/claude-sessions/files/schema.sql  # devices_by_mac dictionary; token via named collection from a Secret
ha-london / ha-sofia                 # MQTT integration on ha-london; bridge user on ha-sofia's Mosquitto add-on
monitoring alerts                    # SiteAgentSyncStale (replaces LondonRoleSyncStale), HeadscalePolicyPushStale, HeadscalePolicyPushFailing, HeadscalePolicyDrift, HeadscaleApiKeyExpiring, TailscaleProbeReachesApiServer, Valchedrym fail2ban down
docs: architecture/{london-site,dns,networking,vpn}.md, runbooks, service-catalog
```

**Structure decision**: The app stays one TanStack Start service. Router-side code and integrations live in infra, as `london-roles` does today.

## Complexity Tracking

No constitution violations.
