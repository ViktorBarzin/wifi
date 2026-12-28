# Direction d: Keyring

A role is a key and a guest has no key. Every role badge carries a small key icon in that role's color, and guest shows an empty dashed ring. On "Roles and networks" the four sites stand as houses on one baseline, their networks drawn as rooms, with the tailnet as the road under them. Picking a role lights the rooms that key opens, fully or "named hosts only", and marks where nina-ipad is. Everything else stays quiet: white panels on a cool mineral ground, one typeface, and color used only to mean a role or a state.

## Fonts

- **Atkinson Hyperlegible Next** (Google Fonts), weights 400 to 800, for everything. It was drawn for low-vision readers: 0 and O, 1 and l, and I are distinct, which helps with IPs and MAC addresses and suits a family audience. Hierarchy comes from weight and size: 44 px device name, 32 px page title, 20 px section, 16 px body, 13 to 14 px detail. Tabular figures everywhere, and no monospace.

## Colors

| Token | Hex | Use |
|---|---|---|
| paper | `#EDF1EE` | page ground |
| surface | `#FFFFFF` | panels, houses |
| sunk | `#F4F7F5` | rail, inset blocks |
| ink | `#17272A` | text, tailnet road |
| ink-2 / ink-3 | `#465659` / `#5E6D70` | secondary and detail text |
| line | `#D2DBD6` | borders |
| accent | `#0C5E68` | primary actions, focus, current nav |
| warn / ok / bad | `#744600` / `#22694A` / `#9A2E27` | temporary roles, success, refusals |

Role keys (text on tint):

| Role | Key | Tint |
|---|---|---|
| admin | `#7A3E9D` | `#F1E7F6` |
| storage | `#24704A` | `#E0F0E6` |
| infra-ha | `#8A5508` | `#F7EAD3` |
| infra-k8s | `#2E55A4` | `#E2E9F7` |
| media | `#A3325B` | `#F7E2E9` |
| iot | `#5B6618` | `#ECEFD5` |
| guest | `#56666A` | `#E8EDEB` |

These map one to one onto Tailwind v4 `@theme` color tokens, for example `--color-role-storage`. Radii follow hierarchy: 16 px panels, 10 px controls and inset blocks, 7 px inputs, full pills for role chips.

## Behaviour in the mock

- `#this-device`: "Give nina-ipad storage" applies her own role, closes her open request and updates what the device reaches. There is an undo.
- `#request`: switching device or role recomputes what each role adds or loses against the current role. The summary shows Now against With, the fallback date and the "replaces your open request" note.
- `#admin-requests`: approve, change then approve, and refuse with a note all work, and each moves the request into "Recent decisions".
- `#admin-devices`: search and filters, a list grouped by house, and a detail panel that becomes a full sheet on the phone. Changing a temporary role by hand says that it cancels the fallback.
- Invented for the mock: last-seen times for each device, and link targets for open ports (`http://<device>:<port>/`).
