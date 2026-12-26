# Contract: what other systems read from the registry

- Only pods in the cluster can reach these paths (`consumer.cluster-only`).
  - The `wifi` NetworkPolicy admits the `phpipam` and `claude-sessions` namespaces on port 3000.
  - nginx on `10.0.20.215` and the Traefik ingress both answer 403 for `/api/registry/`.
- Each consumer has its own bearer token in Vault `secret/wifi`, and each endpoint accepts only its own consumer's token; any other token, a router's included, gets 401 with no body.

  | Endpoint                 | Env (also `_FILE`)          | Vault `secret/wifi` key     |
  | ------------------------ | --------------------------- | --------------------------- |
  | `/api/registry/names`    | `REGISTRY_TOKEN_PHPIPAM`    | `registry_token_phpipam`    |
  | `/api/registry/macs.tsv` | `REGISTRY_TOKEN_CLICKHOUSE` | `registry_token_clickhouse` |

- In the cluster the app is `http://wifi.wifi.svc.cluster.local:3000`.
- Both answers are `text/tab-separated-values` with a header line; every line ends in `\n`.

## `GET /api/registry/names` (phpipam-import)

Serves `inventory.names-from-registry` and the `name.*` requirements. The response is TSV with a header line:

```
name	site	ip	macs
viktor-iphone	london	192.168.8.199	46:ae:bb:74:a8:e6,f8:2a:e2:64:7c:f7
```

- There is one row per named Known device, at its last-seen site, sorted by name.
- The address is the device's Site reservation there (of the most recently seen MAC that has one), else the address of its newest sighting there. A device with neither is left out.
- `macs` is every MAC of the device, sorted and joined by commas.
- The importer publishes `<name>.viktorbarzin.lan` A and PTR records for each row, in one pass with no site suffix (research R4).

## `GET /api/registry/macs.tsv` (ClickHouse dictionary `devices_by_mac`)

Serves `logs.resolve-at-query`.

```
mac	device	owner
46:ae:bb:74:a8:e6	viktor-iphone	Viktor
```

- There is one row per MAC of every Known device that has a name or an owner, sorted by MAC. `device` or `owner` is empty when the device has none.
- The token comes from a ClickHouse named collection that a Secret loads, never from the DDL.

## Headscale policy push

Serves `role.tailnet`.

1. The registry reads the base policy from Vault `secret/headscale` `base_policy`.
2. It adds:
   - a `hosts` entry `kd-<name>: <tailnet ip>/32` for each linked node;
   - one grant per role, from that role's hosts to the role's destinations, taken from the same table the routers get.

   The per-user grants in the base policy stay as they are.
3. It runs Headscale's check, then sets the policy through the API.
4. If the check or the set fails, the last good policy stays in force, and the registry records a tailnet sync failure and alerts on it.
5. The registry re-pushes when the base policy in Vault changes.

## Presence (on the routers, not the registry)

Serves the `presence.*` requirements. See research R6.

- The registry's only part is the `own` lines in the router contract.
- At Sofia and London, `site-agent` publishes these retained topics to the Mosquitto on that router:
  - `homeassistant/device_tracker/kd/<device-id>/config`: `unique_id` `kd_<device-id>`, `name` (the device's name, or `<owner> device`), `state_topic`, `json_attributes_topic`, `source_type: router`;
  - `devices/<device-id>/state`: `home` or `not_home`;
  - `devices/<device-id>/attributes`: `{macs, owner, last_seen}`.
- When a device leaves the `own` list, the agent clears its config topic.
- All three are retained.
- The Sofia broker bridges only `homeassistant/device_tracker/kd/+/config out 1` and `devices/# out 1` to ha-sofia's broker at `192.168.1.8:1883`, as the user `site-agent-sofia`. (`kd_+` is no valid MQTT filter: `+` must fill a whole level.)
