# Data model: Device registry

Postgres through Drizzle, additive migrations (constitution: "Infra path only"). The existing tables `devices`, `device_roles`, `device_names` and `sync_state` are migrated, then dropped in a later migration once nothing reads them.

## Tables

### `sites`

| Column                   | Type                    | Rules                                                                                                                    |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`                     | text PK                 | `sofia`, `london`, `valchedrym`, `mladost3`; phase 1 seeds only `london` and `sofia`, the other two rows come in phase 2 |
| `lan_cidr`               | cidr                    | the main LAN; sightings and reservations outside it are ignored                                                          |
| `manage`                 | enum `observe`/`manage` | phase 1: London `manage`, Sofia `observe`; no reservations or role rules go to an observed site (`site.observe-only`).   |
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

| Column                                   | Type                                            | Rules                                                                                                                        |
| ---------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `id`                                     | uuid PK                                         |                                                                                                                              |
| `name`                                   | text unique null                                | lower-case DNS label (`name.unique`)                                                                                         |
| `owner_id`                               | uuid null → `people` on delete set null         |                                                                                                                              |
| `role`                                   | enum null                                       | `role.fixed-list`; null = guest                                                                                              |
| `tailnet_node_id`                        | bigint unique null                              | Headscale node id (`device.tailnet-link`); flagged when Headscale no longer lists the node (`tailnet_sync.missing_node_ids`) |
| `last_site`                              | text null → `sites`, `last_seen_at` timestamptz | derived on each sighting (`device.last-seen-site`)                                                                           |
| `created_at`, `updated_at`, `updated_by` |                                                 |                                                                                                                              |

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

| Column      | Type                                                                                         | Rules                                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mac`       | macaddr → `device_macs` on delete cascade                                                    | PK (`mac`, `site`) (`reservation.one-per-mac-per-site`)                                                                                                   |
| `site`      | text → `sites`                                                                               |                                                                                                                                                           |
| `ip`        | inet null                                                                                    | one Known device per address per site: `EXCLUDE USING gist (site WITH =, ip WITH =, device_id WITH <>)`; null = pending (`reservation.pending-when-full`) |
| `source`    | enum `registry`/`router`                                                                     | where it was last edited                                                                                                                                  |
| `device_id` | uuid; (`mac`, `device_id`) → `device_macs` (`mac`, `device_id`) on update and delete cascade | the device owning `mac`; follows it through a merge                                                                                                       |

Rows stay one per MAC. Two MACs of one device may share an address: a router section with two MACs is one reservation of one device, two rows on one address. Migration 0009 adds `device_id`, backfilled from `device_macs`, with the exclusion constraint (extension `btree_gist`) in place of `unique (site, ip)`. The constraint is checked at commit (`DEFERRABLE INITIALLY DEFERRED`): a merge moves the source's MACs and the cascade rewrites their reservations one row at a time, so a device with two MACs on one address would clash with itself halfway. An insert without `device_id`, as the image before 0009 writes it, gets its MAC's device from a trigger, so that image stays a working rollback.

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

### `tailnet_sync`

One row, `id` = 1 (CHECK), seeded by migration 0010: the tailnet push's state (`role.tailnet`).

| Column                        | Type                        | Notes                                                                                                                                 |
| ----------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `last_pushed_sha`             | text null                   | SHA-256 hex of the policy text the registry last set; null before the first push, so the first push over the seeded base is not drift |
| `last_pushed_at`              | timestamptz null            |                                                                                                                                       |
| `last_in_sync_at`             | timestamptz null            | the last pass that left the live policy equal to the built one                                                                        |
| `last_error`, `last_error_at` | text null, timestamptz null | the last failure; a good pass clears `last_error` and keeps `last_error_at`                                                           |
| `drift_count`                 | bigint, default 0           | live policies that were neither the built one nor the last one set                                                                    |
| `missing_node_ids`            | bigint[], default `{}`      | linked node ids Headscale no longer lists (`device.tailnet-link`); the admin list flags them                                          |
| `api_key_expires_at`          | timestamptz null            | the registry key's expiry, read at most hourly                                                                                        |

## State changes

- **New MAC sighted** (main LAN, not owned) → new `known_devices` row + `device_macs` row → suggestion pass.
- **A named device's MAC sighted at a site where that MAC has no reservation** (or the device just named, for each MAC and site in its sightings) → reserve the MAC's current address there if it is outside the pool and no other MAC holds it, else a free address outside the pool → `site_reservations` (`reservation.auto-for-named`); bump that site's `version`.
- **Role / name / reservation change** → bump the affected sites' `version` and NOTIFY inside the same transaction (constitution: "A role write and its notice are one transaction"). The tailnet needs no notice: every 60 s the push builds the policy from the current roles and links, compares it with Headscale's live one, and sets it when they differ (`tailnet_sync`).
- **Merge(a → b)** → move `a`'s MACs (with their reservations, which are per MAC) and sightings to `b`. The chosen name and owner go on `b`; the role is the admin's choice, or for a non-admin the shared role or none (`merge.no-role-gain`). Delete `a`, bump every site, so each presence site drops `a`'s tracker (`merge.keeps-history`, `presence.follows-merge`).
- **Router report** → if it drops more than 5 or 20% of `last_router_set`, store a `sync_conflicts` row of kind `mass_delete` and import nothing (`sync.no-mass-delete`).
- **Site switched from observe to manage** → set `last_router_set` to the registry's reservations there, one entry per address with its MACs and the device's name. The router's next report imports every edit made on the router since, deletes included; at a site with no reservations yet that is every main-LAN section (`migrate.router-reservations`).
- **Device unnamed** → delete its reservations with `source = registry` (`reservation.unnamed-dynamic`); ones imported from a router (`source = router`) stay, because they existed before the registry (`outcome.no-lost-reservations`).
- **Router report at a managed site** → compare per MAC the router's set (R), `last_router_set` (L) and the registry's reservations (G). Changed on the router only (G = L): import it, with `source = router`; a router delete deletes the reservation. Changed on both sides: keep G and store an `overwritten` conflict. An address another device holds: store a `refused` conflict. Unknown MACs of a changed section join the device of its known MACs, or make one new unnamed device; a section with MACs of two devices is `refused`. A device with no name takes the section's name when it is valid, telling, on one device in R, not reserved and not another device's; another device's name gives a merge suggestion instead (`sync.import-names`). Any change bumps the site's `version`; a new MAC or name on a device bumps every site.

## Migration from London tables

Migration 0007 seeds the `london` site (192.168.8.0/24, `manage`, `enforce`, `ha_site`) and the `sofia` site (192.168.1.0/24, `observe`, `log`, `ha_site`), with London's `version` one past `sync_state.roles_version` so the format-2 agent refetches once. Each `devices` row on 192.168.8.0/24, and each MAC with a `device_roles` or `device_names` row, becomes one `known_devices` row with a `device_macs` row and, when it was leased on the main LAN, a London `sightings` row; a lease on the guest network with no role or name is not migrated (`device.no-guest-network`). Its `device_names.name` becomes the device name unchanged, including the 8 names that end in `-london`: those devices live only in London, and the registry never adds or removes a site suffix (`name.no-site-suffix`). Every consumer of `<name>-london.viktorbarzin.lan` keeps working, because phpipam-import publishes the registry name as it is. `fixed_ip` becomes its London `site_reservations` row (`source=registry`), and `device_roles.role` becomes its role. Owners are set by Viktor after migration; until then every device is unowned and only an admin or the self-service own-role path changes roles. London's `mode` is `enforce`; Sofia starts in `log` (`migrate.london-data`).

## Phase 3: self-service and the access map

### `known_devices` (new columns)

| Column          | Type               | Notes                                                                                                                                                                                       |
| --------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role_ends_at`  | timestamptz null   | set only by an approval with an end date (`role.end-date`)                                                                                                                                  |
| `role_fallback` | `device_role` null | the role at approval time, or that role's own fallback when it was temporary; null with `role_ends_at` set means guest. Every other role write clears both (`role.hand-change-cancels-end`) |

### `role_requests`

| Column                              | Type                                                        | Notes                                                                                       |
| ----------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `id`                                | bigserial PK                                                |                                                                                             |
| `device_id`                         | FK `known_devices` null                                     | `ON DELETE SET NULL`; deleting a device cancels its open request first                      |
| `device_name`                       | text                                                        | the device's label when asked (name, else MAC and hostname), for the history after a delete |
| `requester_sub`                     | text                                                        | the Authentik subject                                                                       |
| `requester_person_id`               | FK `people` null                                            | null for a newcomer until approval records them                                             |
| `requester_name`, `requester_email` | text, text null                                             | email null when only the placeholder is known                                               |
| `newcomer`                          | boolean                                                     | asked before being let in (`request.newcomer-admitted`)                                     |
| `from_role`                         | `device_role` null                                          | the device's role when asked                                                                |
| `role`                              | `device_role`                                               | asked for (`request.any-role`)                                                              |
| `reason`                            | text null                                                   |                                                                                             |
| `ends_at`                           | timestamptz null                                            | asked-for end date                                                                          |
| `status`                            | enum `open`, `approved`, `refused`, `replaced`, `cancelled` |                                                                                             |
| `asked_at`, `decided_at`            | timestamptz, timestamptz null                               |                                                                                             |
| `decided_by`                        | text null                                                   | admin username                                                                              |
| `approved_role`, `approved_ends_at` | `device_role` null, timestamptz null                        | may differ from the ask (`request.admin-decides`)                                           |
| `note`                              | text null                                                   | the admin's note                                                                            |

Partial unique index on `device_id` where `status = 'open'` (`request.one-open-per-device`). A new request for a device sets the open one to `replaced` in the same transaction. A merge keeps the survivor's open request, or moves the merged-away device's when the survivor has none, and cancels the other.

### `site_networks`

| Column              | Type                                                                       | Notes                                                                                 |
| ------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `phpipam_subnet_id` | integer PK                                                                 |                                                                                       |
| `site_name`         | text null                                                                  | the phpIPAM section name (Sofia, London, Valchedrym, Mladost 3); null for the tailnet |
| `cidr`              | cidr                                                                       |                                                                                       |
| `kind`              | enum `home`, `guest`, `iot`, `management`, `servers`, `cameras`, `tailnet` | from `custom_registry_kind`                                                           |
| `vlan`              | integer null                                                               |                                                                                       |
| `description`       | text                                                                       | phpIPAM's description                                                                 |
| `read_at`           | timestamptz                                                                |                                                                                       |

A read replaces the whole table in one transaction. One row in `network_sync` (`id` = 1) keeps `last_read_at`, `last_error` and `last_error_at` (`access.networks-from-inventory`).

### State changes

- **Request made** → replace the device's open request, insert `open`, commit, then email the admins (`request.email-admins`).
- **Approved** → in one transaction: set the role through the normal role write (version bump and NOTIFY), set `role_ends_at` and `role_fallback` when an end date was approved, set the owner when the device has none, mark the request `approved`; for a newcomer, add the person and approve the access request. Then email the requester.
- **Refused** → mark `refused` with the note; email the requester.
- **End date passes** → the 60 s loop sets the fallback role through the normal role write and clears both columns (`role.end-date`).
