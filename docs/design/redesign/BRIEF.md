# Device registry redesign: mock brief

This brief is shared by four design mocks. Each mock is one self-contained HTML file showing the same six screens in its own visual direction. The owner picks one direction, and the app is then rebuilt in it.

## The product

A household runs a small network across four houses ("Sites"). Every phone, laptop, TV and plug that joins a house's home Wi-Fi becomes a **Known device** in the **Device registry**, a web app. The registry names devices, records their owner, and gives each device a **Device role**. The role decides what the device may reach beyond its own Wi-Fi: the file server, the home-automation hub, the server network. A device with no role is a **guest**. The same role holds at every house the device visits, and on the private VPN (the "tailnet").

Today the app is sparse: a card for "the device you are on", a short list of your devices, and one dense admin table. People do not understand what a role means, cannot ask for one, and cannot see which networks exist. The redesign must make the app **truly self-service** and **self-explanatory**:

- A person sees the device they are on, what it can reach now, and what each other role would add.
- A person asks for a role for a device (a **Role request**) and sees its status.
- Anyone signed in can see each house's networks and which roles reach which network.
- Admins decide requests quickly and manage devices without one packed table.

Use these words exactly: **device**, **role**, **guest**, **owner**, **site** (shown as "house" is fine in friendly copy, pick one and keep it), **role request**, **tailnet**. Never "zone", "permission", "group" or "VLAN" for a role. "VLAN" is fine when naming a network.

## Rules the screens must express

**Roles** (fixed list). Every device on a home network, guest or not, reaches the basics: the sign-in page, the log collector and the web gateway.

| Role | Plain meaning | Reaches beyond the basics |
|---|---|---|
| admin | Everything | Every network and port, at every house and on the tailnet |
| storage | Family files | file-server (the NAS at Main house): file shares, TCP 445 |
| infra-ha | Home-automation hub | file-server NFS (TCP 2049); server-host 10.0.20.200 TCP 19532, 8554, 8080, 5432; cluster API 10.0.20.100 TCP 6443; web gateway |
| infra-k8s | Server machines | the whole Server network 10.0.20.0/24, any port |
| media | TVs and speakers | Nothing beyond the basics today (show this honestly) |
| iot | Smart plugs and sensors | Nothing beyond the basics today (show this honestly) |
| guest (no role) | Visitors | The basics only |

Show what a role reaches **by name first** ("file-server: file shares"), with the IP and port as small secondary detail.

**Role requests.**
- A signed-in person asks for one role on one device: the device they are on, or any device they own. They may add a reason and propose an end date: no end, 1 day, 1 week, 1 month, or a chosen date.
- Any role may be asked for, admin included.
- An admin approves as asked, approves with a different role or end date, or refuses with an optional note.
- One open request per device; a new one replaces it. After a refusal the person may ask again.
- A newcomer (signed in but not yet let into the registry) uses the same form. Approving their first request also lets them in.
- When a role with an end date expires, the device goes back to the role it had before. A change by hand before then cancels the fallback.
- Admins get an email for each new request; the requester gets one when it is decided. The UI can mention this ("We emailed the admins").
- A member can still give the device they are on their **own** role (storage for members) with one tap, no request needed.

**Networks per site** (from the address inventory). Shown to signed-in people.

| Site | Network | Range | Who reaches it |
|---|---|---|---|
| Main house | Home Wi-Fi | 192.168.1.0/24 | every device on it; others by role per host |
| Main house | Guest Wi-Fi | 192.168.11.0/24 | isolated |
| Main house | IoT (not in use yet) | 192.168.12.0/24 | none yet |
| Main house | VLAN 10 Management | 10.0.10.0/24 | admin |
| Main house | VLAN 20 Servers | 10.0.20.0/24 | admin, infra-k8s; infra-ha and storage to named hosts only |
| Main house | VLAN 30 Cameras | 10.0.30.0/24 | admin |
| City flat | Home Wi-Fi | 192.168.8.0/24 | every device on it |
| City flat | Guest Wi-Fi | 192.168.9.0/24 | isolated |
| City flat | IoT (not in use) | 192.168.10.0/24 | none yet |
| Village house | Home Wi-Fi | 192.168.0.0/24 | every device on it |
| Grandparents | Home Wi-Fi | 192.168.3.0/24 | every device on it |
| (everywhere) | Tailnet | 100.64.0.0/10 | linked devices, by role |

Main house and City flat are **managed** (the registry enforces roles there); Village house and Grandparents are **observed only** for now. The servers live at Main house, so the server networks are reached from other houses through the site link.

## Made-up data (use only this; no real names)

People: **Maria** (admin), **Alex** (member), **Nina** (member), **Teo** (newcomer, not yet let in), **Grandma Rosa** (has no sign-in).

Devices (name, owner, role, site last seen):
- maria-iphone, Maria, admin, Main house
- maria-macbook, Maria, admin, City flat
- alex-pixel, Alex, storage, Main house
- alex-thinkpad, Alex, storage until 3 Jan (temporary, falls back to guest), Main house
- nina-ipad, Nina, guest, Main house
- nina-laptop, Nina, storage, City flat
- teo-phone, Teo, guest, Main house
- living-room-tv, no owner, media, Main house
- file-server, no owner, infra-k8s, Main house (open ports: 443 "DSM", 445, 5000 "File Station")
- ha-hub, no owner, infra-ha, Main house (open port 8123 "Home Assistant")
- kitchen-plug, no owner, iot, Main house
- printer, no owner, guest, City flat (open port 80 "Printer status")
- unnamed device 3a:f1:..., no owner, guest, Village house, first seen 2 days ago

Open role requests:
- Teo, teo-phone, storage, no end date, "To back up my photos to the family drive", 2 hours ago (newcomer)
- Nina, nina-ipad, storage, 1 week, "Need the school scans on the drive", yesterday
- Alex, alex-thinkpad, admin, 1 day, "Fixing the printer at the flat", 20 minutes ago

Decided: Nina's earlier request for admin on nina-laptop, refused, note "Ask me when you need it", 5 days ago.

Would-block counts (admin view; traffic a role would refuse once a site enforces): ha-hub to 10.0.20.201 udp/53 x812; nina-ipad to 192.168.1.13 tcp/445 x14.

## The six screens

Each must work at desktop width (about 1280 px) and phone width (390 px). Make each screen reachable by URL hash so it can be screenshotted directly: `#this-device`, `#request`, `#my-devices`, `#access`, `#admin-requests`, `#admin-devices`. Default to `#this-device`. A visible nav between them.

1. **This device** (`#this-device`), signed in as Nina on nina-ipad (guest) at Main house. Shows: the device, its role, what it reaches now, its one-tap own-role option (storage), a clear "Ask for another role" path, her open request status ("storage for 1 week, waiting for an admin, asked yesterday").
2. **Request a role** (`#request`), the form: pick device (this one or one she owns), pick a role with what each adds over the current role, reason, end date. Make the comparison obvious: "storage adds: file-server file shares".
3. **My devices** (`#my-devices`), Nina's devices with role, site, temporary-role end dates, rename, past requests (the refusal with its note), claim/merge hints if natural.
4. **Roles and networks** (`#access`), the explanation: each role and what it reaches by name; each site's networks; which roles reach which network. A diagram or map is welcome here; it is the heart of "self-explanatory". Highlight where "your device" sits.
5. **Admin: requests** (`#admin-requests`), signed in as Maria: the three open requests with approve, approve-with-change (role, end date), refuse-with-note; recent decisions.
6. **Admin: devices** (`#admin-devices`), all devices: search and filter (site, role, owner, unnamed), each device's role, owner, site, last seen, open ports as clickable links with page titles, would-block counts, temporary roles. Not one packed table: find a calmer structure (list plus detail panel, grouped rows, expandable rows, whatever fits).

## Constraints

- One file: `index.html` in your assigned folder, inline CSS and JS. Web fonts from Google Fonts are allowed; no other external requests, no frameworks from CDNs.
- Static: buttons can switch states with a few lines of JS, nothing needs a backend.
- Accessible contrast; readable on a phone; no horizontal scroll at 390 px except inside a deliberately scrollable table.
- The production app is TanStack Start + Tailwind v4 + shadcn/ui, so a direction that maps onto Tailwind tokens is easier to build. This is a hint, not a limit.
- Add a short `NOTES.md` beside it: the direction's name, its idea in three sentences, fonts and colors.
