# Quickstart: prove the device registry works

## Prerequisites

- The app is deployed at `https://devices.viktorbarzin.me`, and you are signed in as an admin.
- `site-agent` is running on the sites under test (`logread -e site-agent` shows `sync ok`).
- Viktor's iPhone has a private Wi-Fi address set to Fixed.

## Local checks

```sh
bun run check && bun run typecheck && bun test ./src     # unit tests name their spec IDs
bun run test:e2e                                          # Playwright, real Postgres, mock Authentik
sh scripts/site-agent/test.sh                             # infra repo: agent against a fake router root and a stub server
```

## Live scenarios

| #   | Do                                                                                                             | Expect                                                                                                                                                     | Spec IDs                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1   | Join the iPhone to London, then to Sofia                                                                       | Two devices or one merge suggestion with evidence; confirm it. One device, two MACs, last site Sofia                                                       | `device.*`, `merge.*`                                                                          |
| 2   | Name it `viktor-iphone`                                                                                        | Sofia reservation appears; within 1 h `dig viktor-iphone.viktorbarzin.lan` gives the Sofia address                                                         | `reservation.auto-for-named`, `name.resolves-last-seen`                                        |
| 3   | Add a reservation in the Sofia GL UI, or switch an observed site to manage                                     | Within 5 min the registry shows it; a first managed sync imports every section, two-MAC ones whole                                                         | `sync.every-site`, `migrate.router-reservations`                                               |
| 4   | Change the same reservation in both places within one cycle                                                    | Registry value on the router; the conflict is listed                                                                                                       | `sync.registry-wins-ties`                                                                      |
| 5   | Sofia in log mode: open a homelab port the device's role lacks                                                 | Connection works; "would block" lists it                                                                                                                   | `role.log-would-block`                                                                         |
| 6   | Switch Sofia to enforce; repeat                                                                                | Rejected; London unaffected                                                                                                                                | `role.site-mode`, `role.enforced-every-site`                                                   |
| 7   | Change the iPhone's role while a long download (offloaded flow) runs at Sofia                                  | The connection drops within 5 min; on the tailnet the role's extra grant appears or goes                                                                   | `role.change-cuts-connections`, `role.tailnet`                                                 |
| 8   | `kill -9` `site-agent`, then `/etc/init.d/firewall reload`                                                     | Main LAN unenforced, guest network still closed to the homelab; site flagged, alert fires                                                                  | `role.agent-down-fails-open`, `role.guest-network-closed`                                      |
| 8b  | Agent running, `/etc/init.d/firewall reload`                                                                   | Role rules and sets come back at once from the state file                                                                                                  | `role.enforced-every-site`                                                                     |
| 8c  | Push a reservation that clashes on IP                                                                          | `dnsmasq --test` fails, old config kept, error shown; DHCP never stops                                                                                     | `sync.never-breaks-dhcp`                                                                       |
| 8d  | Make the router report 0 reservations                                                                          | Nothing deleted; a mass-delete conflict is shown                                                                                                           | `sync.no-mass-delete`                                                                          |
| 9   | Phone at London: check both Home Assistants; then stop the registry and rejoin Wi-Fi                           | ha-london `home`, ha-sofia `not_home`; still `home` with the registry down                                                                                 | `presence.*`                                                                                   |
| 10  | Query `netsec.london_flows` for the iPhone's old MAC                                                           | The `dictGet` column shows `viktor-iphone`, Viktor                                                                                                         | `logs.resolve-at-query`                                                                        |
| 10b | `curl https://devices.viktorbarzin.me/api/registry/names` from a LAN                                           | 403                                                                                                                                                        | `consumer.cluster-only`                                                                        |
| 11  | Open `https://wifi.viktorbarzin.me`                                                                            | Redirects to devices; the London agent keeps syncing                                                                                                       | `app.renamed-devices`                                                                          |
| 12  | Within 6 h of a web device being seen (a printer), open `/admin`                                               | Its Ports cell links `80` to `http://<address>/` with the page title, and the time of the check                                                            | `ports.*`, `outcome.web-page-one-click`                                                        |
| 13  | Link the iPhone to its Headscale node in `/admin`, then from mobile data open an address only its role reaches | Within 60 s `headscale policy get` shows `kd-<name>` and its role's grants; the address answers. A node Headscale no longer lists shows "not in Headscale" | `device.tailnet-link`, `role.tailnet`, `role.same-everywhere`                                  |
| 14  | As a member on a guest device, ask for storage for 1 day with a reason                                         | The request shows as waiting; every admin has an email with a link within 1 min                                                                            | `request.one-role-one-device`, `request.email-admins`, `request.status-visible`                |
| 15  | As an admin, approve it with the end date changed to 1 hour                                                    | The device is storage at every site; the requester has an email; after 1 hour plus 1 min it is a guest again                                               | `request.admin-decides`, `request.approve-applies`, `request.email-requester`, `role.end-date` |
| 16  | Sign in as someone not yet let in and ask for storage on the device in use; approve it                         | They are let in, appear in people, and the device is storage                                                                                               | `request.newcomer-admitted`                                                                    |
| 17  | Open roles and networks as a member                                                                            | Every role lists what it reaches by name; each site's networks with ranges and which roles reach them; the current device's network marked                 | `access.*`                                                                                     |
| 18  | Stop phpIPAM, reload roles and networks                                                                        | The last networks read show, with their time                                                                                                               | `access.networks-from-inventory`                                                               |

## Sofia's approved names

The first managed sync names a device from its router section only when the device has no name (`sync.import-names`). Viktor approved other names for Sofia: the Sofia DNS names of 2026-12-26, with four changes (infra `docs/plans/2026-12-26-device-registry-phase-2.md`, "Inventory and names"). phpipam-import publishes a registry name within 30 minutes and puts it ahead of a lease name. A router name such as `pve` must therefore not reach the registry in place of `proxmox`.

Do it in this order:

1. Before you switch Sofia to manage, give the names in the "Before" rows. Find each device by its Sofia address in `/admin`. Sofia is still observed, so a name makes no reservation there. The import then keeps these names and changes only the router section names.
2. After the first import (54 reservations on 51 addresses), give the names in the "After" rows. These devices are new to the registry, or the import found no telling name for them.
3. Within 24 h, check that `dig -x <address>` gives each name.

| Address | Router section name now | Approved name       | When                                                                                          |
| ------- | ----------------------- | ------------------- | --------------------------------------------------------------------------------------------- |
| .2      | opnsense-wan            | `opnsense-wan`      | none: the import gives it                                                                     |
| .4      | idrac                   | `idrac-r730`        | Before (`idrac` is a reserved name)                                                           |
| .5      | huawei-ups              | `huawei-ups`        | Before                                                                                        |
| .6      | sw2-tl-sg105pe          | `switch-garaj`      | Before                                                                                        |
| .7      | 192-168-1-7             | `wifi-router-garaj` | Before                                                                                        |
| .8      | ha-sofia                | `ha-sofia`          | Before                                                                                        |
| .10     | rpi-sofia               | `rpi-sofia`         | Before; one device with `.16`, so one name                                                    |
| .11     | paradox-ip150           | `alarm-ip150`       | Before                                                                                        |
| .12     | ND8006                  | `marantz-player`    | Before; the import adds its second MAC                                                        |
| .13     | NAS-Barzini             | `synology-nas`      | Before                                                                                        |
| .14     | ems-esp                 | `boiler-ems-esp`    | Before                                                                                        |
| .15     | network-device          | `alarm-ch9121-ha`   | Before                                                                                        |
| .16     | rpi-sofia               | `rpi-sofia`         | the `.10` device                                                                              |
| .17     | Home-400                | `home-400`          | Before                                                                                        |
| .18     | 192-168-1-18            | `re605x-extender`   | After; then merge the extender's sighted device (seen at `.18`) into it                       |
| .19     | sony-tv-hol             | `sony-tv-hol`       | Before; the import adds its second MAC                                                        |
| .50     | TY-WR                   | `breaker-apartment` | Before                                                                                        |
| .51     | TY-WR                   | `breaker-garage`    | Before                                                                                        |
| .52     | network-device          | `zigbee-gateway`    | Before                                                                                        |
| .53     | espressif               | `gas-detector`      | Before                                                                                        |
| .55     | neff-dishwasher-…       | `neff-dishwasher`   | Before                                                                                        |
| .56     | iRobot-…                | `irobot-s9`         | Before                                                                                        |
| .57     | bosch-washer-…          | `bosch-washer`      | Before                                                                                        |
| .58     | bosch-dryer-…           | `bosch-dryer`       | Before                                                                                        |
| .59     | sofia-printer           | `hp-printer`        | After                                                                                         |
| .60     | wlan0                   | `temp-hum-garage`   | Before                                                                                        |
| .61     | Yale-Linus-L2           | `yale-front-door`   | Before                                                                                        |
| .62     | wlan0                   | `led-corridor`      | Before                                                                                        |
| .64     | wlan0                   | `led-living-room`   | Before                                                                                        |
| .65     | wlan0                   | `led-kitchen-upper` | Before                                                                                        |
| .66     | wlan0                   | `led-kitchen-lower` | Before                                                                                        |
| .67     | wlan0                   | `led-kids-room`     | Before                                                                                        |
| .68     | network-device          | `dehumidifier`      | Before                                                                                        |
| .69     | network-device          | `ac-living-room`    | Before                                                                                        |
| .70     | lwip0                   | `irrigation-pots`   | After                                                                                         |
| .71     | network-device          | `bt-gateway-garage` | Before                                                                                        |
| .72     | espressif               | `vent-garage`       | Before                                                                                        |
| .95     | 192-168-1-95            | none                | stays unnamed: it has no Sofia DNS name                                                       |
| .100    | BGSOF-JR8LGX3           | `emo-work-laptop`   | Before                                                                                        |
| .101    | Emils-iPhone            | `emo-iphone`        | Before                                                                                        |
| .102    | EMO-LAPTOP2             | `emo-laptop2`       | none: the import gives it                                                                     |
| .103    | iPad                    | `emo-ipad`          | Before                                                                                        |
| .104    | Portal-…                | `portal`            | After                                                                                         |
| .110    | bambu-p2s               | `bambu-p2s`         | none: the import gives it                                                                     |
| .111    | shelly-plug-p2s         | `shelly-plug-p2s`   | Before                                                                                        |
| .127    | pve                     | `proxmox`           | Before; infra config uses `proxmox`                                                           |
| .134    | network-device          | `esp-home`          | Before                                                                                        |
| .200    | 192-168-1-200           | `hydrawise`         | After                                                                                         |
| .205    | anca-mba                | `anca-mba`          | After: accept the import's merge suggestion into London's `anca-mba` if it is the same laptop |
| .207    | viktorbarzin-mac        | `mbp-london`        | none: the registry already has it                                                             |
| .230    | WIN10Pro-DS32           | `win10-ds32`        | Before                                                                                        |

`iphone` → `valia-iphone` has no Sofia reservation. Name it in `/admin` when it is next seen. Owners (Emil, Valia, Viktor, Anca) are set in the same pass.
