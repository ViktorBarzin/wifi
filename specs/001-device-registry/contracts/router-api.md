# Contract: router API, format 3

The body is plain text lines, as in `format=2` (constitution: "The router API is a versioned text contract"). Every line ends in `\n`. Every request carries `Authorization: Bearer <site token>`, and the token decides the site:

| Env (each also `<NAME>_FILE`) | Vault `secret/wifi` key | Site   |
| ----------------------------- | ----------------------- | ------ |
| `ROUTER_TOKEN_LONDON`         | `router_token_london`   | london |
| `ROUTER_TOKEN_SOFIA`          | `router_token_sofia`    | sofia  |
| `ROUTER_TOKEN` (legacy)       | `router_token`          | london |

A token that is unset or unreadable turns off that site's API; the app still starts. On the router the token is `/etc/site-agent.token` (mode 600).

`format=2` (`/api/router/roles`, `/api/router/leases`) stays unchanged for London's `london-roles` agent and is the rollback path. It is served from the registry's tables and accepts either London token; any other site's token gets 401.

## `GET /api/router/state?format=3&since=<version>&set=<sha256>|unreadable[&wait=0]`

- The server long-polls for up to `ROUTER_POLL_TIMEOUT_MS` (50 s) until the site's `version` differs from `since`. Only a version change wakes the poll; a set mismatch is answered at the timeout, so a router that keeps reporting the same set never loops.
- `&wait=0` makes it answer at once. Valchedrym and Mladost 3 poll this way every 60 s.
- `set` is the hash of the router's current reservation set (below), or `unreadable` when `uci` failed. `unreadable`, or a site that has never reported a set, always gets `set needed`.
- `since=0` is a router with no state: it never gets `unchanged`.
- A poll whose `since` is the site's current version stamps the site's last sync (`sync.site-status`). A router that keeps polling with an older version, because it refused a body, is not syncing and is never stamped.

The body for a **managed** site:

```
version <N>
mode log|enforce
set ok|needed
all <dst-cidr> <proto>/<ports>|any              # every device on the main LAN reaches this (role.everyone-reaches)
role <role> <dst-cidr> <proto>/<ports>|any      # one line per grant, the same at every site; every role in ROLES has at least one
dev <mac> <role>                                # one line per MAC of every device with a role, whatever site it was seen at
host <mac>[,<mac>...] <ip> <name|->             # one line per reserved address at this site: its MACs (one device), sorted
own <device-id> <name|-> <owner> <mac>[,<mac>...]   # presence sites only: owned devices and their MACs
```

- The lines come in that order: `all`, then `role` in `ROLES` order, then `dev`, `host` and `own`, each sorted by MAC (`host` by its first MAC, `own` by device id).
- `<ports>` uses iptables multiport syntax (`443`, `19532,8554,8080,5432`); `any` alone means every protocol and port.
- `<owner>` is `people.name` with each run of whitespace (and any `"` or `\`) replaced by `_`.

An **observed** site (`site.observe-only`) gets only `version`, `mode`, `set` and, at a presence site, the `own` lines: no `all`, `role`, `dev` or `host`. A managed body always has `all` lines, so a body with none is observed: the agent applies no rules and no reservations, whatever its own configuration says.

A `host` line's name `-` (a device with no name) leaves the router section's name as it is.

`unchanged <N>` replaces the whole body when `since` equals the version and the set matches.

The server sends no `flush` lines. The agent flushes the conntrack entries of every MAC whose role differs from its previous state, a removed `dev` line included.

What the agent does with it:

1. Writes the `all`, `role` and `dev` lines to its state file. The firewall include rebuilds the rules from that file on every firewall reload (research R1).
2. Applies the `host` lines by editing the section that already holds any of a line's MACs, so the section holds exactly that line's MACs, address and name; then runs `dnsmasq --test` before reloading, and rolls back if the test fails (R3). It refuses a body that lists one MAC or one address twice.
3. Publishes `own` devices as MQTT trackers on the router's broker (R6).
4. Flushes the conntrack entries of each MAC whose role changed.

If any role name is unknown, or a `dev` line's role has no `role` line, the agent refuses the whole response and keeps its last state.

### The set hash

SHA-256, lowercase hex, of the router's main-LAN host lines `host <macs> <ip> <name|->`:

- `<macs>` are lowercase colon form, sorted and joined by commas;
- `<name>` is the section's name with whitespace as `_`, or `-`;
- the lines are sorted with `LC_ALL=C` and each ends in `\n`;
- the empty set hashes the empty string (`e3b0c442…b855`).

Both sides test one fixed vector. The lines

```
host 46:ae:bb:74:a8:e6 192.168.8.199 viktor-iphone
host aa:bb:cc:dd:ee:01,aa:bb:cc:dd:ee:02 192.168.8.20 -
```

hash to `14ed2bee7e9f3f44d21690350e340ec7ca340ae8869ac69fac43930a9fe3414c` (wifi `src/server/report.server.test.ts`, infra `scripts/site-agent/test.sh`).

## `PUT /api/router/report?format=3`

The agent sends a report when the server answered `set needed`, after a DHCP event, and at least every 5 minutes. The body is at most 1 MiB:

```
pool <start-ip> <end-ip>                         # the main LAN's dynamic range
lease <mac> <ip> <hostname|*>                    # current leases and ARP entries on the main LAN
host <mac>[,<mac>...] <ip> <name|->              # every main-LAN dhcp host section, any section name
hosts-unreadable                                 # in place of host lines when uci failed
block <mac> <dst> <proto>/<port> <count>         # log mode: unsampled would-block counts since the last report
error dhcp-test <text>                           # a rolled-back reservation change
```

No `host` line and no `hosts-unreadable` is an empty set.

What the server does, in one transaction:

- stores the pool (`reservation.outside-pool`);
- records each lease inside the site's main LAN as a sighting (`device.sightings`, `device.no-guest-network`);
- adds the `block` counts to `would_block` per MAC, destination and `<proto>/<port>` (`role.log-would-block`);
- records each `error dhcp-test` as a `dhcp_test_failed` conflict (`sync.never-breaks-dhcp`);
- keeps the host set (main-LAN lines only) as the site's `last_router_set`, except:
  - `hosts-unreadable`, or a set that drops more than 5 MACs or more than 20% of the MACs in `last_router_set`, is held as one `mass_delete` conflict, and `last_router_set` stays (`sync.no-mass-delete`). An admin confirms the new set by dismissing that conflict; the next report with the same set is then kept. At a managed site a MAC counts as dropped only while the registry still reserves an address for it there: the agent removes the sections of reservations the registry cleared or deleted, and those are no mass delete.
  - at a managed site, it imports what the router changed since `last_router_set`, per MAC (`sync.every-site`, R3). A MAC added, moved or deleted on the router while the registry kept its reservation is imported, with no pool or lease check; unknown MACs of a section join the device of its known MACs, or make one new unnamed device. An address another device holds, or a section with MACs of two devices, is a `refused` conflict (`sync.reject-clash`, `merge.never-automatic`). A change on both sides keeps the registry's and is an `overwritten` conflict; the agent rewrites the router on its next apply (`sync.registry-wins-ties`). A router that has not yet applied a registry change is no conflict and imports nothing. A section's name becomes the name of a device that has none under `sync.import-names`. Switching a site from observe to manage sets `last_router_set` to the set the registry reserves there, one entry per address: the next report imports every router edit made since, deletes included, and at a site with no reservations yet every main-LAN section (`migrate.router-reservations`). Any change bumps the site's version.

A report does not stamp the site's last sync; only a current poll does. The site row is read without a lock and written once, at the end, so a report locks device rows before the site row, in the same order as registry writes. The pool is stored at that end too: a report's own sightings see the pool of the report before it.

The same open conflict is recorded once, however many reports repeat it. At most once an hour, the report path also expires unnamed devices (`retention.unnamed-30-days`).

It answers `ok <version>`.

## Errors

- `401` with no body: the token is wrong, or belongs to no site.
- `409 format`: the format is unknown.
- `400`: the state query is malformed.
- `413`: the report is over 1 MiB.
- `422 <line>`: a report line is malformed. The agent logs it and keeps its last state.

## Metrics

- `wifi_router_last_poll_timestamp_seconds`: London's last format-2 poll.
- `wifi_site_last_sync_timestamp_seconds{site}`: each site's last poll at its current version, for sites that have synced. The alert `SiteAgentSyncStale` fires when it is over 600 s old.
