# Data model: Device registry

Postgres through Drizzle, additive migrations (constitution: "Infra path only"). The existing tables `devices`, `device_roles`, `device_names` and `sync_state` are migrated, then dropped in a later migration once nothing reads them.

## Tables

### `sites`

| Column                   | Type                    | Rules                                                                                                                    |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`                     | text PK                 | `sofia`, `london`, `valchedrym`, `mladost3`; phase 1 seeds only `london` and `sofia`, the other two rows come in phase 2 |
| `lan_cidr`               | cidr                    | the main LAN; sightings and reservations outside it are ignored                                                          |
| `manage`                 | enum `observe`/`manage` | phase 1: London `manage`, Sofia `observe`; no reservations or role rules go to an observed site (`site.observe-only`)    |
| `mode`                   | enum `log`/`enforce`    | new site starts `log` (`role.site-mode`)                                                                                 |
| `version`                | bigint, default 0       | bumped with NOTIFY in the same transaction as any change that site's router must apply                                   |
| `last_sync_at`           | timestamptz             | `sync.site-status`; stale after 10 min                                                                                   |
| `last_router_set`        | jsonb null              | the router's reservation set at last sync (R3)                                                                           |
| `pool_start`, `pool_end` | inet null               | the dynamic range the agent reports (`reservation.outside-pool`)                                                         |
| `ha_site`                | bool, default false     | Sofia and London: the site runs presence (R6)                                                                            |
| `check_ports`            | bool, default false     | the cluster reaches this LAN, so its devices get port checks; migration 0008 sets it for Sofia and London (`ports.*`)    |

### `people`

| Column                                | Type             | Rules                         |
| ------------------------------------- | ---------------- | ----------------------------- |
| `id`                                  | uuid PK          |                               |
| `name`                                | text unique      |                               |
| `auth_sub`                            | text unique null | the Authentik account, if any |
| `ha_person_sofia`, `ha_person_london` | text null        | HA `person.*` ids             |

### `known_devices`

| Column                                   | Type                                            | Rules                                                                       |
| ---------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------- |
| `id`                                     | uuid PK                                         |                                                                             |
| `name`                                   | text unique null                                | lower-case DNS label (`name.unique`)                                        |
| `owner_id`                               | uuid null → `people` on delete set null         |                                                                             |
| `role`                                   | enum null                                       | `role.fixed-list`; null = guest                                             |
| `tailnet_node_id`                        | bigint unique null                              | Headscale node id (`device.tailnet-link`); flagged when the node disappears |
| `last_site`                              | text null → `sites`, `last_seen_at` timestamptz | derived on each sighting (`device.last-seen-site`)                          |
| `created_at`, `updated_at`, `updated_by` |                                                 |                                                                             |

Expiry: delete where `name`, `owner_id` and `role` are all null, no `site_reservations` row exists, and `last_seen_at < now() - 30 days` (`retention.unnamed-30-days`).

### `device_macs`

| Column      | Type                                     | Rules                                             |
| ----------- | ---------------------------------------- | ------------------------------------------------- |
| `mac`       | macaddr PK                               | one MAC belongs to exactly one Known device       |
| `device_id` | uuid → `known_devices` on delete cascade |                                                   |
| `extender`  | text null                                | the extender that made it (`device.extender-mac`) |

### `sightings`

| Column                                          | Type                                      | Rules                                   |
| ----------------------------------------------- | ----------------------------------------- | --------------------------------------- |
| `mac`                                           | macaddr → `device_macs` on delete cascade |                                         |
| `site`                                          | text → `sites`                            |                                         |
| `ip` inet, `hostname` text null, `last_seen_at` |                                           | PK (`mac`, `site`) (`device.sightings`) |

### `site_reservations`

| Column   | Type                                      | Rules                                                             |
| -------- | ----------------------------------------- | ----------------------------------------------------------------- |
| `mac`    | macaddr → `device_macs` on delete cascade | PK (`mac`, `site`) (`reservation.one-per-mac-per-site`)           |
| `site`   | text → `sites`                            |                                                                   |
| `ip`     | inet null                                 | unique per site; null = pending (`reservation.pending-when-full`) |
| `source` | enum `registry`/`router`                  | where it was last edited                                          |

### `sync_conflicts`

`id` uuid, `site`, `device_id` null (on delete set null), `kind` (`overwritten`/`refused`/`mass_delete`/`dhcp_test_failed`), `router_value` jsonb, `registry_value` jsonb, `at`, `dismissed_at`. Serves `sync.registry-wins-ties` and `sync.reject-clash`.

### `merge_suggestions`

`device_id` (unnamed), `target_id` (both → `known_devices` on delete cascade), `evidence` text[], `at`, `dismissed_at`. PK (`device_id`, `target_id`); `device_id` ≠ `target_id`. Never acted on automatically (`merge.never-automatic`).

### `would_block`

`site`, `mac`, `dst` inet, `port`, `count`, `last_at`. PK (`site`, `mac`, `dst`, `port`). `port` is text holding `<proto>/<port>`, for example `tcp/443`. `mac` has no foreign key, so a count for a MAC not yet sighted is kept. Fed by the agent's unsampled counters in log mode (`role.log-would-block`).

### `port_checks`

`mac` PK → `device_macs` on delete cascade, `site` → `sites`, `ip` inet, `checked_at` timestamptz. One row per MAC: the last check of its current address (`ports.replace-result`).

### `open_ports`

`mac` → `port_checks` on delete cascade, `port` int, `scheme` text null (`http`/`https` when the port answered HTTP), `title` text null. PK (`mac`, `port`). A check deletes the MAC's rows and inserts the new set in one transaction (`ports.replace-result`, `ports.web-title`).

### `reserved_names`

`name` PK. Names the registry never gives out (`wpad`, `localhost`, `isatap`, `router`, `gateway` and the infra host names phpipam-import publishes), next to the live Technitium check (`name.unique`). Migration 0007 seeds the list; an admin edits it.

## State changes

- **New MAC sighted** (main LAN, not owned) → new `known_devices` row + `device_macs` row → suggestion pass.
- **A named device's MAC sighted at a site where that MAC has no reservation** (or the device just named, for each MAC and site in its sightings) → reserve the MAC's current address there if it is outside the pool and no other MAC holds it, else a free address outside the pool → `site_reservations` (`reservation.auto-for-named`); bump that site's `version`.
- **Role / name / reservation change** → bump the affected sites' `version` and NOTIFY inside the same transaction (constitution: "A role write and its notice are one transaction"). A role change also marks the tailnet policy dirty.
- **Merge(a → b)** → move `a`'s MACs (with their reservations, which are per MAC) and sightings to `b`. The chosen name and owner go on `b`; the role is the admin's choice, or for a non-admin the shared role or none (`merge.no-role-gain`). Delete `a`, bump every site, so each presence site drops `a`'s tracker (`merge.keeps-history`, `presence.follows-merge`).
- **Router report** → if it drops more than 5 or 20% of `last_router_set`, store a `sync_conflicts` row of kind `mass_delete` and import nothing (`sync.no-mass-delete`).

## Migration from London tables

Migration 0007 seeds the `london` site (192.168.8.0/24, `manage`, `enforce`, `ha_site`) and the `sofia` site (192.168.1.0/24, `observe`, `log`, `ha_site`), with London's `version` one past `sync_state.roles_version` so the format-2 agent refetches once. Each `devices` row on 192.168.8.0/24, and each MAC with a `device_roles` or `device_names` row, becomes one `known_devices` row with a `device_macs` row and, when it was leased on the main LAN, a London `sightings` row; a lease on the guest network with no role or name is not migrated (`device.no-guest-network`). Its `device_names.name` becomes the device name unchanged, including the 8 names that end in `-london`: those devices live only in London, and the registry never adds or removes a site suffix (`name.no-site-suffix`). Every consumer of `<name>-london.viktorbarzin.lan` keeps working, because phpipam-import publishes the registry name as it is. `fixed_ip` becomes its London `site_reservations` row (`source=registry`), and `device_roles.role` becomes its role. Owners are set by Viktor after migration; until then every device is unowned and only an admin or the self-service own-role path changes roles. London's `mode` is `enforce`; Sofia starts in `log` (`migrate.london-data`).
