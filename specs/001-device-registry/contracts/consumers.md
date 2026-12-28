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

## phpIPAM import trigger

Serves `inventory.import-on-change` (`src/server/phpipam-import.server.ts`).

- `phpipam-import` (infra `stacks/phpipam`) runs when the registry starts it, and once a day on its CronJob's own schedule for the sources the registry does not see (Kubernetes, Headscale, the Valchedrym and Mladost 3 routers, enrichment).
- Every registry write that `publish`es and every batch of router sightings pokes the trigger. A pass runs 30 s after the first poke of a burst.
- A pass takes the SHA-256 of the names TSV above, every sighting (MAC, site, address, hostname) and every Site reservation. It starts nothing when that equals `phpipam_import_sync.last_fingerprint`.
- Otherwise it lists the Jobs labelled `app=phpipam-import` in namespace `phpipam`. While one has no true `Complete` or `Failed` condition, it asks again every 60 s. Then it copies the CronJob `phpipam-import`'s `jobTemplate` into a new Job, `generateName: phpipam-import-registry-`, with `ttlSecondsAfterFinished: 86400`, and stores the fingerprint, the time and the Job's name.
- The pod reads the API with its own service account `wifi` (automounted token). A Role in `phpipam` lets it list Jobs, create Jobs and get that one CronJob.
- `PHPIPAM_IMPORT_TRIGGER`: `on` or `off`. Unset means off.
- A failed pass records `last_error` (`not configured: ...`, `unreachable: ...`, `kubernetes <status> on <method> <path>`, `registry: ...`) and tries again after 5 minutes. The first pass after a restart compares with the stored fingerprint, so a restart alone starts no import.

| Metric                                               | Alert                                               |
| ---------------------------------------------------- | --------------------------------------------------- |
| `wifi_phpipam_import_trigger_ok`                     | `DeviceRegistryPhpipamTriggerFailing`: 0 for 30 min |
| `wifi_phpipam_import_last_started_timestamp_seconds` |                                                     |

## `GET /api/registry/macs.tsv` (ClickHouse dictionary `devices_by_mac`)

Serves `logs.resolve-at-query`.

```
mac	device	owner
46:ae:bb:74:a8:e6	viktor-iphone	Viktor
```

- There is one row per MAC of every Known device that has a name or an owner, sorted by MAC. `device` or `owner` is empty when the device has none.
- The token comes from a ClickHouse named collection that a Secret loads, never from the DDL.

## Headscale policy push

Serves `role.tailnet`, `role.same-everywhere`, `device.tailnet-link` and `outcome.role-applies-in-5min`. See research R5.

**Inputs**

- The base policy: Vault `secret/headscale` `base_policy`, which Terraform writes from `stacks/headscale/acl.hujson` as canonical JSON. The app reads it from the env var `HEADSCALE_BASE_POLICY`, through an ExternalSecret that refreshes every 5 minutes and restarts the pod when it changes.
- The API key: Vault `secret/wifi` `headscale_api_key`, as `HEADSCALE_API_KEY`. It is all-access in Headscale 0.29.9, so it lives nowhere else.
- `HEADSCALE_API_URL`: `http://headscale.headscale.svc.cluster.local:8080`.
- `TAILNET_PUSH`: `on` or `off`. Unset means off.

**The policy** (`src/lib/tailnet-policy.ts`)

1. The base policy, unchanged. Its per-user grants are the floor.
2. A `hosts` entry `kd-<name>: <tailnet IPv4>/32` for each linked Known device that has a role. An unnamed device uses `kd-<device id>`. The base must have no `kd-` host.
3. For each role, in `ROLES` order, that has at least one such device: one grant per row of `ROLE_GRANTS[role]`, the table the routers get:
   - `src`: the role's `kd-` aliases, sorted;
   - `dst`: the row's destination, with `0.0.0.0/0` written as `0.0.0.0/1` and `128.0.0.0/1`, because Headscale refuses `0.0.0.0/0` in grants;
   - `ip`: `["*"]` for `any`, else one `<proto>:<port>` per port, with a range `a:b` written as `a-b`.

   The grants follow any grants the base has. With none to add, no `grants` key is added. `EVERYONE_GRANTS` are not used on the tailnet.
4. The text is `JSON.stringify(policy, null, 2)`: the same links give the same bytes.

**The pass**, every 60 s (`src/server/tailnet.server.ts`)

1. List the nodes (`GET /api/v1/node`) and map each node id to its first IPv4. A linked node that is not listed adds nothing, and its id goes to `tailnet_sync.missing_node_ids`.
2. At most hourly, list the API keys (`GET /api/v1/apikey`) and store the expiry of the key whose prefix matches the first 22 characters of the registry's key.
3. Build the policy and read the live one (`GET /api/v1/policy`).
4. If the live policy differs from the built one and from the last policy the registry set, count one drift.
5. If the live policy differs from the built one, run Headscale's check (`POST /api/v1/policy/check`). On 400, record `refused: <message>` and set nothing. Otherwise set it (`PUT /api/v1/policy`).
6. Record the time of the pass as in sync.

Any failure (`unauthorized` for 401 or 403, `unreachable`, `headscale <status>`, `not configured: <names>`, `base policy: <reason>`) is recorded in `tailnet_sync.last_error`, and the last good policy stays in force.

**Base tests outrank roles.** Headscale's check runs the base's `tests` block against the whole built policy and refuses all of it on any failure. So a role grant that breaks a base test holds back every device's role and link changes, not only that device's. While the last pass failed, `/admin` shows "The tailnet push failed at ..." with the recorded error, and `HeadscalePolicyPushFailing` fires after 10 minutes. The admin fixes it by changing that device's role or link, or the base test in infra `stacks/headscale/acl.hujson`.

**Metrics**, only while `TAILNET_PUSH` is on

| Metric                                                                          | Alert                                         |
| ------------------------------------------------------------------------------- | --------------------------------------------- |
| `wifi_tailnet_policy_last_in_sync_timestamp_seconds`, 0 before the first pass   | `HeadscalePolicyPushStale`: older than 1 h    |
| `wifi_tailnet_policy_last_push_timestamp_seconds`                               |                                               |
| `wifi_tailnet_policy_drift_count`                                               | `HeadscalePolicyDrift`: rose in the last hour |
| `wifi_tailnet_sync_ok`                                                          | `HeadscalePolicyPushFailing`: 0 for 10 min    |
| `wifi_tailnet_links_missing`                                                    |                                               |
| `wifi_headscale_api_key_expiry_timestamp_seconds`, 0 when the key is not listed | `HeadscaleApiKeyExpiring`: within 14 days     |

**Undo**

- Turn the push off: `TAILNET_PUSH=off` in infra `stacks/wifi`.
- Load the base: `vault kv get -field=base_policy secret/headscale | kubectl -n headscale exec -i deploy/headscale -c headscale -- headscale policy set -f /dev/stdin`.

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
