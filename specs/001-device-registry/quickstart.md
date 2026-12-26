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

| #   | Do                                                                                   | Expect                                                                                               | Spec IDs                                                  |
| --- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | Join the iPhone to London, then to Sofia                                             | Two devices or one merge suggestion with evidence; confirm it. One device, two MACs, last site Sofia | `device.*`, `merge.*`                                     |
| 2   | Name it `viktor-iphone`                                                              | Sofia reservation appears; within 1 h `dig viktor-iphone.viktorbarzin.lan` gives the Sofia address   | `reservation.auto-for-named`, `name.resolves-last-seen`   |
| 3   | Add a reservation in the Sofia GL UI                                                 | Within 5 min the registry shows it on that device                                                    | `sync.every-site`                                         |
| 4   | Change the same reservation in both places within one cycle                          | Registry value on the router; the conflict is listed                                                 | `sync.registry-wins-ties`                                 |
| 5   | Sofia in log mode: open a homelab port the device's role lacks                       | Connection works; "would block" lists it                                                             | `role.log-would-block`                                    |
| 6   | Switch Sofia to enforce; repeat                                                      | Rejected; London unaffected                                                                          | `role.site-mode`, `role.enforced-every-site`              |
| 7   | Change the iPhone's role while a long download (offloaded flow) runs at Sofia        | The connection drops within 5 min; on the tailnet the role's extra grant appears or goes             | `role.change-cuts-connections`, `role.tailnet`            |
| 8   | `kill -9` `site-agent`, then `/etc/init.d/firewall reload`                           | Main LAN unenforced, guest network still closed to the homelab; site flagged, alert fires            | `role.agent-down-fails-open`, `role.guest-network-closed` |
| 8b  | Agent running, `/etc/init.d/firewall reload`                                         | Role rules and sets come back at once from the state file                                            | `role.enforced-every-site`                                |
| 8c  | Push a reservation that clashes on IP                                                | `dnsmasq --test` fails, old config kept, error shown; DHCP never stops                               | `sync.never-breaks-dhcp`                                  |
| 8d  | Make the router report 0 reservations                                                | Nothing deleted; a mass-delete conflict is shown                                                     | `sync.no-mass-delete`                                     |
| 9   | Phone at London: check both Home Assistants; then stop the registry and rejoin Wi-Fi | ha-london `home`, ha-sofia `not_home`; still `home` with the registry down                           | `presence.*`                                              |
| 10  | Query `netsec.london_flows` for the iPhone's old MAC                                 | The `dictGet` column shows `viktor-iphone`, Viktor                                                   | `logs.resolve-at-query`                                   |
| 10b | `curl https://devices.viktorbarzin.me/api/registry/names` from a LAN                 | 403                                                                                                  | `consumer.cluster-only`                                   |
| 11  | Open `https://wifi.viktorbarzin.me`                                                  | Redirects to devices; the London agent keeps syncing                                                 | `app.renamed-devices`                                     |
| 12  | Within 6 h of a web device being seen (a printer), open `/admin`                     | Its Ports cell links `80` to `http://<address>/` with the page title, and the time of the check      | `ports.*`, `outcome.web-page-one-click`                   |
