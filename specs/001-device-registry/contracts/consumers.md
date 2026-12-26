# Contract: what other systems read from the registry

- Only pods in the cluster can reach these paths (`consumer.cluster-only`).
  - The `wifi` NetworkPolicy admits the `phpipam` and `claude-sessions` namespaces on port 3000.
  - nginx on `10.0.20.215` and the Traefik ingress both answer 403 for `/api/registry/`.
- Each consumer has its own bearer token in Vault `secret/wifi`.

## `GET /api/registry/names` (phpipam-import)

Serves `inventory.names-from-registry` and the `name.*` requirements. The response is TSV with a header line:

```
name	site	ip	macs
viktor-iphone	london	192.168.8.199	46:ae:bb:74:a8:e6,f8:2a:e2:64:7c:f7
```

- There is one row per named Known device, at its last-seen site. A device with no current address there is left out.
- The importer publishes `<name>.viktorbarzin.lan` A and PTR records for each row, in one pass with no site suffix (research R4).

## `GET /api/registry/macs.tsv` (ClickHouse dictionary `devices_by_mac`)

Serves `logs.resolve-at-query`.

```
mac	device	owner
46:ae:bb:74:a8:e6	viktor-iphone	Viktor
```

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
  - `homeassistant/device_tracker/kd_<device-id>/config`: `name`, `unique_id`, `state_topic`, `json_attributes_topic`, `source_type: router`;
  - `devices/<device-id>/state`: `home` or `not_home`;
  - `devices/<device-id>/attributes`: `{macs, owner, last_seen}`.
- When a device leaves the `own` list, the agent clears its config topic.
- The Sofia broker bridges only `homeassistant/device_tracker/kd_+/config` and `devices/#` out to ha-sofia's broker.
