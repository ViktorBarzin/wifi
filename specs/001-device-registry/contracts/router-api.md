# Contract: router API, format 3

The body is plain text lines, as in `format=2` (constitution: "The router API is a versioned text contract"). Every request carries `Authorization: Bearer <site token>`, and the token decides the site. `format=2` stays unchanged for the London agent until London runs `site-agent`.

## `GET /api/router/state?format=3&since=<version>&set=<sha256>`

- The server long-polls for up to 60 s until the site's `version` passes `since`.
- `&wait=0` makes it answer at once. Valchedrym and Mladost 3 poll this way every 60 s.
- `set` is the hash of the router's current reservation set.

The body:

```
version <N>
mode log|enforce
set ok|needed
all <dst-cidr> <proto>/<ports>                  # every device on the main LAN reaches this (role.everyone-reaches)
role <role> <dst-cidr> <proto>/<ports>|any      # one line per grant; the same lines at every site
dev <mac> <role|guest>                          # one line per MAC with a role
host <mac> <ip> <name|->                        # one line per registry reservation at this site, per MAC
own <device-id> <owner> <mac>[,<mac>...]        # presence sites only: owned devices and their MACs
flush <mac>                                     # MACs whose role changed since <since>
```

`unchanged <N>` replaces the whole body when nothing has changed.

What the agent does with it:

1. Writes the `all`, `role` and `dev` lines to its state file. The firewall include rebuilds the rules from that file on every firewall reload (research R1).
2. Applies the `host` lines by editing the section that already holds each MAC, then runs `dnsmasq --test` before reloading, and rolls back if the test fails (R3).
3. Publishes `own` devices as MQTT trackers on the router's broker (R6).
4. Flushes the conntrack entries of each `flush` MAC.

If any role name is unknown, the agent refuses the whole response and keeps its last state.

## `PUT /api/router/report?format=3`

The agent sends a report when the server answered `set needed`, after a DHCP event, and at least every 5 minutes:

```
pool <start-ip> <end-ip>                         # the main LAN's dynamic range
lease <mac> <ip> <hostname|*>                    # current leases and ARP entries on the main LAN
host <mac>[,<mac>...] <ip> <name|->              # every main-LAN dhcp host section, any section name
hosts-unreadable                                 # in place of host lines when uci failed
block <mac> <dst> <port> <count>                 # log mode: unsampled would-block counts since last report
error dhcp-test <text>                           # a rolled-back reservation change
```

The server stores sightings and runs the two-way comparison with the mass-delete guard (R3). It answers `ok <version>`.

## Errors

- `401`: the token is wrong.
- `409 format`: the format is unknown.
- `422 <line>`: a line is malformed. The agent logs it and keeps its last state.
