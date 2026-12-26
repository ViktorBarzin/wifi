# Data model: Device registry

Postgres through Drizzle, additive migrations (constitution: "Infra path only"). The existing tables `devices`, `device_roles`, `device_names` and `sync_state` are migrated, then dropped in a later migration once nothing reads them.

## Tables

### `sites`
| Column | Type | Rules |
|---|---|---|
| `id` | text PK | `sofia`, `london`, `valchedrym`, `mladost3` |
| `lan_cidr` | cidr | the main LAN; sightings and reservations outside it are ignored |
| `mode` | enum `log`/`enforce` | new site starts `log` (`role.site-mode`) |
| `version` | bigint | bumped with NOTIFY in the same transaction as any change that site's router must apply |
| `last_sync_at` | timestamptz | `sync.site-status`; stale after 10 min |
| `last_router_set` | jsonb | the router's reservation set at last sync (R3) |
| `pool_start`, `pool_end` | inet | the dynamic range the agent reports (`reservation.outside-pool`) |
| `ha_site` | bool | Sofia and London: the site runs presence (R6) |

### `people`
| Column | Type | Rules |
|---|---|---|
| `id` | uuid PK | |
| `name` | text unique | |
| `auth_sub` | text unique null | the Authentik account, if any |
| `ha_person_sofia`, `ha_person_london` | text null | HA `person.*` ids |

### `known_devices`
| Column | Type | Rules |
|---|---|---|
| `id` | uuid PK | |
| `name` | text unique null | lower-case DNS label (`name.unique`) |
| `owner_id` | uuid null → `people` | |
| `role` | enum null | `role.fixed-list`; null = guest |
| `tailnet_node_id` | bigint unique null | Headscale node id (`device.tailnet-link`); flagged when the node disappears |
| `last_site` | text null → `sites`, `last_seen_at` timestamptz | derived on each sighting (`device.last-seen-site`) |
| `created_at`, `updated_at`, `updated_by` | | |

Expiry: delete where `name`, `owner_id` and `role` are all null, no `site_reservations` row exists, and `last_seen_at < now() - 30 days` (`retention.unnamed-30-days`).

### `device_macs`
| Column | Type | Rules |
|---|---|---|
| `mac` | macaddr PK | one MAC belongs to exactly one Known device |
| `device_id` | uuid → `known_devices` on delete cascade | |
| `extender` | text null | the extender that made it (`device.extender-mac`) |

### `sightings`
| Column | Type | Rules |
|---|---|---|
| `mac` | macaddr → `device_macs` on delete cascade | |
| `site` | text → `sites` | |
| `ip`, `hostname`, `last_seen_at` | | PK (`mac`, `site`) (`device.sightings`) |

### `site_reservations`
| Column | Type | Rules |
|---|---|---|
| `mac` | macaddr → `device_macs` on delete cascade | PK (`mac`, `site`) (`reservation.one-per-mac-per-site`) |
| `site` | text → `sites` | |
| `ip` | inet null | unique per site; null = pending (`reservation.pending-when-full`) |
| `source` | enum `registry`/`router` | where it was last edited |

### `sync_conflicts`
`id`, `site`, `device_id` null, `kind` (`overwritten`/`refused`/`mass_delete`/`dhcp_test_failed`), `router_value` jsonb, `registry_value` jsonb, `at`, `dismissed_at`. Serves `sync.registry-wins-ties` and `sync.reject-clash`.

### `merge_suggestions`
`device_id` (unnamed), `target_id` (both → `known_devices` on delete cascade), `evidence` text[], `at`, `dismissed_at`. PK (`device_id`, `target_id`). Never acted on automatically (`merge.never-automatic`).

### `would_block`
`site`, `mac`, `dst`, `port`, `count`, `last_at`. PK (`site`, `mac`, `dst`, `port`). Fed by the agent's unsampled counters in log mode (`role.log-would-block`).

### `reserved_names`
`name` PK. Names the registry never gives out (`wpad`, `localhost`, infra hosts), next to the live Technitium check (`name.unique`).

## State changes

- **New MAC sighted** (main LAN, not owned) → new `known_devices` row + `device_macs` row → suggestion pass.
- **A named device's MAC sighted at a site where that MAC has no reservation** (or the device just named, for each MAC and site in its sightings) → reserve the MAC's current address there if it is outside the pool and no other MAC holds it, else a free address outside the pool → `site_reservations` (`reservation.auto-for-named`); bump that site's `version`.
- **Role / name / reservation change** → bump the affected sites' `version` and NOTIFY inside the same transaction (constitution: "A role write and its notice are one transaction"). A role change also marks the tailnet policy dirty.
- **Merge(a → b)** → move `a`'s MACs (with their reservations, which are per MAC) and sightings to `b`. The chosen name and owner go on `b`; the role is the admin's choice, or for a non-admin the shared role or none (`merge.no-role-gain`). Delete `a`, bump every site, so each presence site drops `a`'s tracker (`merge.keeps-history`, `presence.follows-merge`).
- **Router report** → if it drops more than 5 or 20% of `last_router_set`, store a `sync_conflicts` row of kind `mass_delete` and import nothing (`sync.no-mass-delete`).

## Migration from London tables

Each `devices` row becomes one `known_devices` row with a `device_macs` row and a London `sightings` row. Its `device_names.name` becomes the device name, without a trailing `-london` when the bare name is free (8 of 16 today). `fixed_ip` becomes its London `site_reservations` row (`source=registry`), and `device_roles.role` becomes its role. Owners are set by Viktor after migration; until then every device is unowned and only an admin or the self-service own-role path changes roles. London's `mode` is `enforce`; the other sites start in `log` (`migrate.london-data`).
