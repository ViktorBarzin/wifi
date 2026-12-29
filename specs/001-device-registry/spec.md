# Feature Specification: Device registry for all sites

**Feature Branch**: `wizard/device-registry-spec`

**Created**: 2026-12-26

**Status**: Draft

**Input**: User description: "Grow the London-only wifi app into the cross-site Device registry, renamed devices. One identity per physical device across Sofia, London, Valchedrym and Mladost 3; DHCP stays on each site's router and is configured from the registry; device roles hold at every site and on the tailnet." Decisions: infra ADR-0059 and infra `GLOSSARY.md`, section "Device identity across sites".

Terms in this spec are the glossary's: **Known device**, **Device owner**, **Device registry**, **Site reservation**, **Device role**, **Device merge**. A **Site** is one of Sofia, London, Valchedrym and Mladost 3. Its **main LAN** is the network its household devices join; its guest network is not part of this feature. An **admin** is a member of the app's admin group.

## User Scenarios & Testing _(mandatory)_

### User Story 1 - One record per device, whatever site it is at (Priority: P1)

Viktor opens the registry and sees one entry for his iPhone. The entry lists every MAC the phone has used at every site, where it was last seen and when. A phone or laptop that appears under a MAC nobody has seen before shows up as a new unnamed device, and the registry suggests which existing device it probably is. Viktor confirms the merge, and from then on that MAC is the same device.

**Why this priority**: Every other story hangs off a device record that survives a MAC change. Without it, names, roles and presence break whenever a phone changes networks.

**Independent Test**: Join one phone to the main LAN at two sites, where it uses a different private MAC at each. Confirm the suggested merge. The registry then shows one device with two MACs and the site it was seen at last.

**Acceptance Scenarios**:

1. **Given** a MAC never seen at any site, **When** a site router reports it on its main LAN, **Then** the registry holds a new unnamed Known device owning that MAC.
2. **Given** a Known device "viktor-iphone" owned by Viktor and a new unnamed device announcing the same hostname, **When** Viktor opens the registry, **Then** the new device shows a merge suggestion naming "viktor-iphone" and the reason for it.
3. **Given** a merge suggestion, **When** nobody confirms it, **Then** the two devices stay separate.
4. **Given** Viktor confirms a merge, **When** the merge completes, **Then** one Known device owns both MACs, keeps the surviving device's name, owner and role, and keeps both devices' sighting history.
5. **Given** a device seen only on a guest network, **When** the registry updates, **Then** no Known device is recorded for it.

---

### User Story 2 - A name that finds the device at any site (Priority: P1)

Viktor names his phone "viktor-iphone". From any site or the cluster, `viktor-iphone.viktorbarzin.lan` answers with the phone's address at the site where it was seen last. At every site it visits, the phone gets the same address it had there before.

**Why this priority**: A stable name is the address that stays the same everywhere. It is what Viktor asked for when he asked for the same IP regardless of network.

**Independent Test**: Name a device. Take it to a second site. Its name resolves to its new site address within 30 minutes. When it comes back to the first site it gets its old address again.

**Acceptance Scenarios**:

1. **Given** a named Known device seen first at London, **When** it is seen at Sofia for the first time, **Then** it gets a Site reservation at Sofia and keeps it for later visits.
2. **Given** a named device last seen at Sofia, **When** someone resolves its name, **Then** the answer is its Sofia address, under its name with no site suffix added.
3. **Given** an unnamed Known device, **When** it joins a site, **Then** it gets an ordinary dynamic lease and no Site reservation.
4. **Given** a name that another Known device already has, **When** someone tries to give it to a second device, **Then** the registry refuses it.

---

### User Story 3 - Reservations edited in either place (Priority: P2)

Viktor adds a reservation in the Sofia router's own web UI. The registry imports it within one sync cycle. A reservation set in the registry reaches the router within one sync cycle.

**Why this priority**: The registry becomes the one place for DHCP across sites, and Viktor can still edit in a router's UI.

**Independent Test**: Add a reservation in a site router's UI and see it in the registry. Change it in the registry and see the router change.

**Acceptance Scenarios**:

1. **Given** a reservation added in a site router's UI for a MAC the registry knows, **When** the next sync runs, **Then** the registry records it as that device's Site reservation at that site.
2. **Given** a reservation added in a router's UI for an unknown MAC, **When** the next sync runs, **Then** the registry records a new Known device with that MAC and that Site reservation, and takes the name from the router entry when it has one.
3. **Given** the same reservation changed in the registry and in the router's UI within one sync cycle, **When** the sync runs, **Then** the registry's version is applied to the router, and the registry shows the router edit it overwrote.
4. **Given** a router edit that reserves an address another Known device holds at that site, **When** the sync runs, **Then** the router edit is not applied, and the registry shows it as a conflict.
5. **Given** a site router that cannot reach the registry, **When** it reconnects, **Then** both sides catch up with no edit lost, except one overwritten under scenario 3.

---

### User Story 4 - One role, enforced at every site and on the tailnet (Priority: P2)

Viktor gives his iPhone the admin role once. In London, Sofia, Valchedrym or Mladost 3 the phone reaches what admin reaches; on the tailnet from mobile data its role adds to what its user already reaches there. A device with no role is a guest at every site.

**Why this priority**: Roles that follow the device are half of what a cross-site identity is for. They come after names because enforcing them at three new sites removes access those devices have today.

**Independent Test**: At a site in enforce mode, give a device a role and check that it reaches what that role reaches and nothing more. Take the role away and check that the device's open connections to the homelab stop.

**Acceptance Scenarios**:

1. **Given** a Known device with role media, **When** it opens a connection from any site's main LAN to a homelab destination outside that LAN, **Then** the site's router allows exactly what media reaches and rejects the rest.
2. **Given** a Known device whose role changes, **When** the change is saved, **Then** each site router and the tailnet apply it within one sync cycle, and connections the new role does not allow are cut.
3. **Given** a site in log mode, **When** a device opens a connection its role would not allow, **Then** the connection goes through and the registry records it as "would block".
4. **Given** Viktor switches a site to enforce, **When** the switch is saved, **Then** that site rejects what roles do not allow, and the other sites keep their own mode.
5. **Given** a Known device with a linked tailnet node, **When** the node connects from outside every site, **Then** the tailnet grants it what its role reaches, on top of what its user reaches.
6. **Given** a device with no role at any site in enforce mode, **When** it opens a web service through the cluster's web entry point, the sign-in page or the log collector, **Then** the connection is allowed.
7. **Given** two devices on the same LAN, **When** one connects to the other, **Then** roles play no part.

---

### User Story 5 - Home Assistant knows which site each person's devices are at (Priority: P3)

Both Home Assistant instances get one tracker for each owned Known device. In each Home Assistant the tracker shows home while the device is at that Home Assistant's house (Sofia or London), and away otherwise. The site router works out presence itself, so it keeps working while the registry or the tunnel is down. People's presence keeps working when a phone changes its MAC.

**Why this priority**: The London phone trackers went stale when the SSIDs merged on 2026-11-22. This fixes that for good. Presence comes after names and roles.

**Independent Test**: Take an owned phone to London. ha-london shows its tracker home and ha-sofia shows it away. Change the phone's MAC and merge it; the tracker keeps working with no change in Home Assistant.

**Acceptance Scenarios**:

1. **Given** an owned Known device on London's Wi-Fi, **When** the London router notices it, **Then** ha-london shows its tracker home and ha-sofia shows it away.
2. **Given** that device gone from London's Wi-Fi for the away interval, **When** the London router notices, **Then** ha-london shows it away.
3. **Given** the registry or the tunnel is down, **When** an owned device joins London's Wi-Fi, **Then** ha-london still shows it home.
4. **Given** two owned devices merged into one, **When** the merge completes, **Then** one tracker remains, and the merged-away device's tracker is removed.

---

### User Story 6 - Logs and inventory say whose device it was (Priority: P3)

When Viktor looks at network security logs that record a MAC (London's today) or at the address inventory, each MAC resolves to its Known device and owner as the registry knows them now. A merge or rename also changes how past traffic is labelled.

**Why this priority**: Attribution, not access. It reads from the registry and changes nothing on the network.

**Independent Test**: Merge two devices, then query the logs for past traffic from the merged-away MAC. The query shows the surviving device's name and owner.

**Acceptance Scenarios**:

1. **Given** traffic logged under a MAC, **When** that MAC belongs to a named Known device, **Then** a log query shows the device's name and owner next to the MAC.
2. **Given** the address inventory, **When** it next imports, **Then** every address held by a named Known device carries the registry's name.

---

### User Story 7 - Owners look after their own devices (Priority: P3)

Anca signs in and sees the devices she owns. She can rename them and confirm merges between them. On the device she is using, she can give it her own role or make it a guest, as she can in London today. She cannot set any other role, and she cannot change devices she does not own.

**Why this priority**: The household can keep its own names current and put their own devices online without an admin. Any wider access stays with admins.

**Independent Test**: Sign in as a non-admin owner. Rename an owned device, confirm a merge between two owned devices, and give the device you are on your own role. Setting any other role fails, and so does any change to someone else's device.

**Acceptance Scenarios**:

1. **Given** a signed-in non-admin owner, **When** they rename a device they own, **Then** the new name applies at every site.
2. **Given** a signed-in member on the device they are using, at any site, **When** they give it their own role (storage for members) or make it a guest, **Then** the role applies at every site, and they become its Device owner if it had none.
3. **Given** a signed-in non-admin, **When** they try to set any role other than their own or guest, or to change a role on a device they are not using, **Then** the registry refuses.
4. **Given** a signed-in person on a device that has no owner and no role other than their own, **When** they claim it, **Then** they become its Device owner.
5. **Given** a non-admin merging two of their devices with different roles, **When** the merge completes, **Then** the merged device has no role.

---

### User Story 8 - See what each device serves, and open its web page (Priority: P3)

Viktor looks at the admin device list and sees, next to each device, which common ports it answers on. A port that serves a web page is a link to it, with the page title, so he can tell a printer from a camera and open its settings in one click.

**Why this priority**: It helps name and attribute devices, and finds forgotten web interfaces. It only reads from devices and changes nothing on the network.

**Independent Test**: Wait for a check pass, or start one in a test. A device with a web interface on port 80 shows "80" as a link to `http://<address>/` with its page title, and a device with nothing open shows no ports.

**Acceptance Scenarios**:

1. **Given** a device seen at a site in the last hour, **When** a check pass runs, **Then** the registry records each listed port that accepted a connection, and when it checked.
2. **Given** an open port that answers HTTP or HTTPS, **When** the admin device list shows the device, **Then** the port is a link to that address, port and scheme, labelled with the page title when the page has one.
3. **Given** a device that had open ports, **When** a later check finds none open, **Then** the list shows no ports for it, with the new check time.

---

### User Story 9 - Ask for a role, and get an answer (Priority: P2)

Nina's iPad is a guest and she needs the family files for a week. On the iPad she opens the registry, picks storage, sees that it adds the file server's shares, sets one week and writes why. The admins get an email. Viktor opens the link, approves it, and Nina gets an email; a week later the iPad is a guest again. Teo, who is new, signs in on his phone and asks the same way; approving his request also lets him into the registry.

**Why this priority**: The registry becomes self-service. Today a person cannot ask for any role, and an admin hears about an access request only by opening the admin page.

**Independent Test**: As a member, ask for a role with an end date on the device you are on. Check the admin email, approve with a shorter end date, check the requester's email, and wait past the end date: the device has its earlier role again.

**Acceptance Scenarios**:

1. **Given** a signed-in member on a device they use or own, **When** they ask for a role with a reason and an end date, **Then** the request is open, the admins get an email, and the member sees it as waiting.
2. **Given** an open request, **When** an admin approves it as asked, with another role or another end date, **Then** the device has the approved role at every site, and the requester gets an email saying so.
3. **Given** an open request, **When** an admin refuses it with a note, **Then** the device keeps its role, the requester gets an email with the note, and may ask again.
4. **Given** a device with an open request, **When** someone asks again for that device, **Then** the new request replaces the open one.
5. **Given** a role approved until a date, **When** the date passes, **Then** the device goes back to the role it had before the approval.
6. **Given** a role approved until a date, **When** an admin or the owner changes the role by hand before then, **Then** no fallback happens.
7. **Given** a person who is signed in but not let into the registry, **When** they ask for a role for the device they are using and an admin approves, **Then** they are let into the registry, recorded as a household person, and the device gets the role.

---

### User Story 10 - See what a role reaches, and what each house's networks are (Priority: P2)

Before asking, Nina wants to know what storage would give her and where things live. The registry shows each role and the things it reaches by name, such as "file-server: file shares", with the address and port as detail. It shows each house's networks, from the home Wi-Fi to the server VLAN, which roles reach each one, and which network her device is on.

**Why this priority**: People ask for the wrong role, or none, when they cannot see what a role means. The roles also say honestly where they add nothing yet.

**Independent Test**: Signed in as a member, open the roles and networks page. Every role lists what it reaches, matching what the routers enforce. Add a subnet to a site's section in the address inventory; it appears on the page within an hour.

**Acceptance Scenarios**:

1. **Given** a signed-in member, **When** they open the roles and networks page, **Then** each role shows what it reaches by name, with address and port as detail, and roles that add nothing beyond the basics say so.
2. **Given** the address inventory lists a site's networks, **When** the page loads, **Then** it shows each site's networks with their ranges, and for each network whether a role reaches all of it, named hosts in it only, or nothing.
3. **Given** a member asking for a role, **When** they pick one, **Then** the form shows what it adds to and removes from the device's current role.
4. **Given** the address inventory is unreachable, **When** the page loads, **Then** it shows the networks read last, with the time they were read.

---

### Edge Cases

- **Extender MACs.** Sofia's TP-Link extenders swap a client's MAC for one of their own. A phone that roams between the main router and an extender shows two MACs; the second is merged like any other new MAC, and the registry marks it as extender-made.
- **Rotating private addresses.** A device in rotating mode makes a new unnamed device every rotation. Each one expires 30 days after it was last seen. The merge suggestion points at the right device each time.
- **A full site range.** No free address is left for a new Site reservation. The device keeps its dynamic lease, and the registry shows that the reservation is pending.
- **Seen at two sites at once.** A laptop is wired at Sofia while its Wi-Fi MAC is still in London's lease table. "Last seen" uses the most recent sighting, and the name resolves to that site.
- **A merge of devices with different roles or owners.** An admin picks which name, owner and role survive. A non-admin can merge only devices they own; the merged device keeps a role only when both devices had the same one.
- **Two interfaces in use at once.** A device with Ethernet and Wi-Fi active together (rpi-sofia) keeps a separate reservation for each MAC, so a merge never puts two live interfaces on one address.
- **A router that suddenly lists far fewer reservations.** A reset, a failed read or a "delete all" in a router's UI is not imported as deletions. The registry shows it as a conflict for an admin to confirm.
- **Names a router cannot give uniquely.** Router names that several devices share (`wlan0`, `network-device`) or that say nothing are not imported as names.
- **A guest network while the agent is down.** It stays closed to the homelab by a rule that does not depend on the agent.
- **A router that cannot run the agent.** At Valchedrym and Mladost 3, a router that drops out (memory exhaustion, a USB storage failure) is shown as not syncing, with its last sync time. Its DHCP keeps working from its last applied state.
- **The registry is down.** Every router keeps serving DHCP and enforcing roles from its last applied state, and catches up when the registry is back.
- **Reservations outside the main LAN.** A router reservation for an address on a guest network is left untouched and is not imported.
- **One router entry for several MACs.** A router reservation that lists several MACs imports as one Known device owning all of them.
- **A router upgrade that stops the agent.** The site falls back to no role enforcement rather than treating every device as a guest, and the registry shows the site as not syncing.
- **A device that is away.** A device not seen in the last hour is not checked. The list keeps its last result with the time of that check.
- **A house that cannot be reached.** When the tunnel or a site is down, every device there looks closed. Before checking a site's devices, the registry tries the site's router once; when it does not answer, that site's devices are not checked and keep their last result. A device that answers nothing at a site whose router answers is recorded with nothing open.
- **A web page with a self-signed certificate.** The check accepts any certificate, so the title still shows. The link opens the page as it is.
- **Deletion.** Deleting a named device removes its Site reservations and its name at every site, and makes it a guest everywhere.
- **A request on a device that is merged or deleted.** A merge keeps the surviving device's open request, or the merged-away device's when the survivor has none; the other is cancelled. Deleting a device cancels its open request.
- **The role changes while a request is open.** The fallback after an end date is the role the device had when the request was approved, not when it was made. When that role was itself temporary, the fallback is that role's own fallback, so extending or replacing a temporary role never makes the earlier one permanent.
- **An end date that passes while the registry is down.** The fallback happens as soon as the registry is back.
- **A requester with no email address.** Nothing is sent to them; they see the decision in the registry.
- **A person on a device someone else owns.** They cannot ask for a role for it; they can ask only for a device they use that has no owner, or one they own.

## Requirements _(mandatory)_

### Functional Requirements

**Known devices and MACs**

- **device.one-record-many-macs**: The registry MUST hold each Known device as one record that owns one or more MACs, at most one name, at most one Device owner and at most one Device role.
- **device.auto-record-main-lan**: The registry MUST record a new unnamed Known device for each MAC a site router reports on its main LAN that no Known device owns.
- **device.no-guest-network**: The registry MUST NOT record devices that appear only on a guest network.
- **device.sightings**: The registry MUST keep, for each MAC, the sites it was seen at, its address there and when it was seen last.
- **device.last-seen-site**: The registry MUST show, for each Known device, the site where any of its MACs was seen most recently, and when.
- **device.tailnet-link**: An admin MUST be able to link a tailnet node to a Known device. A device without one is fully supported.
- **device.extender-mac**: The registry MUST mark a MAC that one of the known MAC-rewriting extenders made.

**Merges**

- **merge.suggest**: The registry MUST suggest merging an unnamed Known device into an existing one when it has evidence: the same announced hostname, the same model as reported by Home Assistant, or a device of the same owner that stopped being seen when the new one appeared. The suggestion MUST state the evidence.
- **merge.never-automatic**: The registry MUST NOT merge devices without a person confirming.
- **merge.keeps-history**: A merge MUST keep every MAC and every sighting of both devices on the surviving device.
- **merge.choose-survivor**: The person confirming a merge MUST choose which name and owner the merged device keeps. An admin also chooses the role.
- **merge.no-role-gain**: A merge confirmed by a non-admin MUST leave the merged device with a role only when both devices had that same role; otherwise it has none.

**Retention**

- **retention.unnamed-30-days**: The registry MUST delete a Known device that has no name, no owner, no role and no Site reservation 30 days after it was last seen.
- **retention.keep-curated**: The registry MUST keep a Known device with a name, owner or role until a person deletes it.

**Names**

- **name.unique**: Each name MUST belong to at most one Known device, across all sites, and MUST NOT be a name already in use in `viktorbarzin.lan` or on the registry's reserved list.
- **name.resolves-last-seen**: `<name>.viktorbarzin.lan` MUST resolve to the device's address at the site where it was last seen, within one hour of a new sighting.
- **name.no-site-suffix**: The registry MUST NOT add a site suffix to a name. A name a person chose stays as given, including one that names a site, such as projector-london for a device that lives in London.
- **name.sofia-forward-records**: Registry names at Sofia MUST resolve forward as well as in reverse.

**Site reservations and sync**

- **reservation.auto-for-named**: A named Known device MUST get a Site reservation for each MAC it uses at a site, the first time that MAC is seen there. It keeps the reservation on later visits.
- **reservation.one-per-mac-per-site**: Each MAC MUST have at most one Site reservation per site, and each address at most one Known device. Two MACs of one device MAY share an address, as one router section with two MACs.
- **reservation.outside-pool**: The registry MUST pick new reservation addresses outside the site's dynamic range and away from any address in use there.
- **reservation.unnamed-dynamic**: An unnamed Known device MUST get no automatic Site reservation.
- **reservation.pending-when-full**: When a site has no free address, the registry MUST show the reservation as pending and retry when an address frees up.
- **site.observe-only**: A site the registry does not yet manage MUST be observed only. Its router reports sightings and runs presence, but the registry writes no reservations and no firewall rules there, and creates no automatic Site reservations for it. An admin turns a site from observed to managed.
- **sync.every-site**: Each of the four site routers MUST receive the registry's reservations, names and roles. The registry MUST import reservations added or changed in each router's own UI.
- **sync.cycle-bound**: A change on either side MUST reach the other side within one sync cycle while both are reachable.
- **sync.registry-wins-ties**: When the registry and a router change the same reservation within one sync cycle, the registry's version MUST win, and the registry MUST show the overwritten router edit.
- **sync.reject-clash**: A router edit that reserves an address another Known device holds at that site MUST NOT be applied. The registry MUST show it as a conflict.
- **sync.no-mass-delete**: A router report that drops many reservations at once, or that the router could not read, MUST NOT delete anything in the registry. The registry MUST show it as a conflict for an admin.
- **sync.never-breaks-dhcp**: A site router MUST NOT apply reservations that would stop its DHCP server from starting. It MUST keep its previous configuration and report the failure.
- **sync.import-names**: A router reservation name MUST be imported as a device name only when it is unique and says something about the device.
- **sync.survives-outage**: A site router MUST keep serving DHCP and enforcing roles from its last applied state while the registry is unreachable, and both sides MUST catch up afterwards.
- **sync.site-status**: The registry MUST show, for each site, whether its router is syncing and when it last synced.

**Roles**

- **role.fixed-list**: Device roles MUST be admin, storage, infra-ha, infra-k8s, media and iot. A device with no role is a guest.
- **role.same-everywhere**: A role MUST grant the same homelab destinations at every site and on the tailnet.
- **role.everyone-reaches**: Every device on a main LAN, with or without a role, MUST reach the registry's sign-in page, the log collector and the cluster's web entry point for web services.
- **role.leaves-lan-only**: A role MUST govern only connections that leave the device's own LAN. Traffic between neighbours on one LAN is outside it.
- **role.enforced-every-site**: Each site router MUST enforce Device roles on its main LAN when that site is in enforce mode.
- **role.tailnet**: The tailnet MUST grant a linked tailnet node what its Known device's role reaches, in addition to what the node's user reaches.
- **role.change-cuts-connections**: When a device's role changes, connections the new role does not allow MUST stop within one sync cycle.
- **role.site-mode**: Each site MUST have its own mode, log or enforce, set by an admin. A new site starts in log mode.
- **role.agent-down-fails-open**: A site whose agent is not running MUST enforce no roles on its main LAN rather than treat every device as a guest. The registry MUST flag that site as not syncing.
- **role.guest-network-closed**: A site's guest network MUST stay closed to the homelab, apart from the sign-in page, whether or not the agent runs.
- **role.log-would-block**: In log mode a site MUST let through, and count, each connection its device's role would not allow, per device, destination and port, with no sampling. The registry MUST show these per device.

**Presence**

- **presence.tracker-per-owned-device**: Each of the two Home Assistant instances MUST have one tracker for each owned Known device.
- **presence.home-at-house**: In each Home Assistant a tracker MUST show home while one of the device's MACs is connected at that Home Assistant's site, and away once none has been for the away interval.
- **presence.local**: Presence at a site MUST keep working while the registry or the tunnel is down, from the device list the site router last received.
- **presence.follows-merge**: A merge MUST leave one tracker for the merged device and remove the merged-away device's tracker.

**Consumers**

- **logs.resolve-at-query**: Network security queries over logs that record a MAC MUST resolve it to its Known device and owner as the registry holds them at query time.
- **consumer.cluster-only**: What the registry serves to other systems MUST be reachable only from inside the cluster, never from a site LAN or the tailnet.
- **inventory.names-from-registry**: The address inventory MUST take device names from the registry ahead of router reservation and lease names.
- **inventory.import-on-change**: The registry MUST start the address inventory's import within 1 minute of a change to what the import reads from it (a name, a MAC, a sighting's address or hostname, a reservation), at most one import at a time, and none when nothing changed.

**Editing and access**

- **edit.admin-all**: An admin MUST be able to change every field of every Known device and every site's mode.
- **edit.owner-names-merges**: A non-admin Device owner MUST be able to rename the devices they own and confirm merges between them.
- **edit.own-role-self-service**: A signed-in person MUST be able to give the device they are using, at any site, their own role (admin for admins, storage for members) or make it a guest. Doing so makes them its Device owner if it had none.
- **edit.other-roles-admin-only**: Every other Device role change MUST be an admin action: a direct change or the approval of a Role request.
- **edit.claim-unowned**: A signed-in person MUST be able to become the Device owner of the unowned device they are using, when it has no role or their own role.
- **owner.people-list**: A Device owner MUST be a person from the registry's list of household people. Each one has a name and, optionally, a sign-in account and a person in each Home Assistant.

**Role requests**

- **request.one-role-one-device**: A signed-in person MUST be able to ask for one Device role on one Known device: the device they are using when it has no owner or they own it, or any device they own. A request carries an optional reason and an optional end date: none, 1 day, 1 week, 1 month or a chosen date.
- **request.any-role**: Any role in `role.fixed-list` MAY be asked for, admin included.
- **request.one-open-per-device**: A Known device MUST have at most one open Role request. A new request for it replaces the open one. A person MAY ask again after a refusal.
- **request.admin-decides**: An admin MUST be able to approve an open request as asked, approve it with another role or end date, or refuse it with an optional note.
- **request.approve-applies**: Approving a request MUST set the device's role to the approved one under the same rules as any role change, and make the requester the Device owner when the device has none.
- **request.newcomer-admitted**: A signed-in person who is not yet let into the registry MUST be able to make a request for the device they are using. Approving their request MUST also let them in and record them as a household person.
- **request.email-admins**: Each new request MUST be emailed to every admin, with the person, the device, its current and asked-for role, the reason, the end date and a link to decide it.
- **request.email-requester**: Deciding a request MUST email the requester the outcome, the approved role and end date or the refusal note, when the registry knows their email address.
- **request.status-visible**: A person MUST see each of their requests with its status and the decision note.
- **role.end-date**: A role approved with an end date MUST fall back, within one sync cycle of that date, to the role the device had when the request was approved, or to that role's own fallback when it was temporary.
- **role.hand-change-cancels-end**: Any other change to the device's role before its end date MUST cancel the fallback.

**Explaining access**

- **access.role-reaches-by-name**: Wherever the registry shows a role, it MUST be able to show what that role reaches by name, with address and port as detail, built from the same grants the routers and the tailnet enforce.
- **access.role-compare**: When a person picks a role to ask for, the registry MUST show what it adds to and removes from the device's current role.
- **access.site-networks**: A signed-in member MUST be able to see, for each site, its home, guest and IoT networks, Sofia's management, server and camera networks, and the tailnet, each with its range, and whether each role reaches all of it, named hosts in it only, or nothing. It MUST mark the network the person's current device is on.
- **access.networks-from-inventory**: The registry MUST read the site networks from the address inventory at least hourly, with a read-only key and from inside the cluster, and MUST show the last networks read, with their time, when the inventory is unreachable.

**Open ports**

- **ports.check-every-6h**: Every 6 hours the registry MUST try TCP ports 22, 80, 443, 445, 554, 1883, 5000, 8000, 8080, 8123, 8443 and 9000 on the current address of each Known device seen at a site in the last hour.
- **ports.gentle**: A check pass MUST open at most one connection at a time and wait at most 1.5 s for each port, so the checks stay slow and low.
- **ports.web-title**: For each open port the registry MUST try one HTTP request, HTTPS first on 443 and 8443 and plain HTTP first elsewhere, then the other scheme once. It MUST accept any certificate and record the scheme and the page title when a response comes back.
- **ports.replace-result**: Each check of a device MUST replace that device's previous result and record when it ran. A device not checked keeps its last result.
- **ports.show-admin**: The admin device list MUST show each device's open ports and the time of its last check. A port that answered HTTP or HTTPS MUST be a link to that scheme, address and port, labelled with the page title when there is one.

**Rename and migration**

- **app.renamed-devices**: The app MUST be reachable as `devices.viktorbarzin.me`. `wifi.viktorbarzin.me` MUST redirect there, and existing router agents MUST keep working throughout.
- **migrate.london-data**: Every existing London device, name, fixed address and role MUST become a Known device with the same MAC, London Site reservation and role, with no change in what the London router enforces. Every name moves unchanged.
- **migrate.router-reservations**: The first sync at each site MUST import the router's existing reservations under `sync.every-site`, losing none.

### Key Entities

- **Known device**: one physical device. It has a name, a Device owner and a Device role, each optional; its MACs; an optional linked tailnet node; and the site it was last seen at.
- **MAC sighting**: one MAC at one site. It holds the address, the time it was last seen, the hostname the device announced, and whether an extender made the MAC.
- **Site**: Sofia, London, Valchedrym or Mladost 3. It has a main LAN range, a mode (log or enforce), a sync status and its last sync time.
- **Site reservation**: the fixed address one MAC of a Known device gets at one site. It records where it was last edited (registry or router) and whether it is pending.
- **Household person**: someone who can own devices. It has a name, an optional sign-in account and an optional Home Assistant person at each house.
- **Merge suggestion**: an unnamed device, its likely match and the evidence.
- **Port check**: the result of the last check of one MAC at its address: when it ran, and each open port with its web scheme and page title, if any.
- **Sync conflict**: a router edit the registry overwrote or refused, with both versions.
- **Role request**: one person's ask for one role on one Known device. It holds the reason, the asked-for end date, its status (open, approved, refused, replaced or cancelled), the admin who decided, the approved role and end date, and the decision note.
- **Temporary role**: a device's role with an end date and the role it falls back to.
- **Site network**: one network of one site as the address inventory lists it: its name, range and VLAN, and when the registry read it.

## Success Criteria _(mandatory)_

### Measurable Outcomes

- **outcome.one-entry-per-phone**: After merges are confirmed, each household phone, tablet and laptop appears as exactly one Known device across all four sites.
- **outcome.name-follows-in-1h**: A named device's name resolves to its new site's address within one hour of the device joining that site.
- **outcome.same-address-on-return**: A named device gets the same address at a site on every visit after the first, with no exceptions.
- **outcome.role-applies-in-5min**: A role change is in force at every site in enforce mode and on the tailnet within 5 minutes.
- **outcome.no-lost-reservations**: No reservation that existed on any site router before the first sync goes missing.
- **outcome.presence-survives-mac-change**: When a household phone changes its MAC, its owner's presence is correct again in both Home Assistants within 5 minutes of the merge being confirmed, with no Home Assistant edit.
- **outcome.web-page-one-click**: Within 6 hours of a device being seen, each web page it serves on a listed port opens from the admin device list in one click.
- **outcome.dhcp-survives-outage**: With the registry or the site-to-site tunnel down for an hour, no device at any site loses its address or its role.
- **outcome.request-without-help**: A household member who has never used the registry can ask for a role for their device, from sign-in to sent request, without asking anyone how.
- **outcome.admin-hears-in-1min**: Every admin has the email for a new request within 1 minute of it being made.
- **outcome.role-ends-on-time**: A temporary role is gone at every site in enforce mode and on the tailnet within 10 minutes of its end date.

## Assumptions

- Port checks run from the registry in the cluster, which reaches both main LANs, Sofia directly and London over the tunnel. Sites the cluster cannot reach get no checks. The checks are slow on purpose, because the intrusion detection on the Sofia firewall may read a fast sweep as a scan.
- IPv4 only. IPv6 addresses (Sofia's private Matter prefix) are out of scope.
- A sync cycle is at most 5 minutes; changes made in the registry reach a reachable router faster.
- The away interval for presence is 10 minutes with no connection at that site. Home Assistant's own GPS trackers stay alongside, and the person entities decide how to combine them.
- Merge suggestions read Home Assistant's device model by MAC. Both Home Assistant registries are already readable by the address inventory.
- The Valchedrym and Mladost 3 routers have little memory and fragile storage. The agent on them does only what this spec needs, and their enforcement uses the firewall tools those routers already have.
- Device roles rest on MACs, which anyone on a main LAN can copy, and at Sofia a device can route around the home router to the server firewall. Roles keep household devices in their lane; the server firewall and each service's own sign-in stay the security boundary.
- On the tailnet, each user's existing access stays as the floor and a role adds to it.
- Delivery is phased. Phase 1 manages London and observes Sofia. Phase 2 manages Sofia, first in log mode; Valchedrym and Mladost 3 join in phase 2.
- The Vermont complex network and the mx2 cloud host are not sites for this feature.
- The household people list starts with the people who already own devices in London and Sofia, and an admin edits it.
- Every page follows one design: the look of the shared component library `@viktorbarzin/ui` (its App shell, with a sidebar and a phone tab bar, and its neutral theme with Geist; see app-stack `specs/001-ui`), plus the app's own role and success and warning colours and the drawn houses, with the screens and explanations of `docs/design/redesign/d` (the house map, the role-by-network grid, the now-and-after panels, the admin list grouped by house with inline editing). Viktor chose the screens on 2026-12-28 from four mocks (`docs/design/redesign/BRIEF.md` holds the brief); the look of mock A gave way to the shared library on 2026-12-29, when every app on the stack moved to one theme.
- The address inventory is phpIPAM. Its site networks sit in one section per site; pod and service ranges, transit links, WireGuard, IPv6 and non-site sections are not site networks.
- Email goes through the homelab's own mail server, at no cost.
