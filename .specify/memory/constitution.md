# wifi constitution

## Core principles

### Every device is a guest until it has a role

A Known device with no role is a guest at every site. The roles are the fixed list in `src/lib/roles.ts`. The router agent refuses a list with a role it does not know, so a new role reaches the router before this app sends it.

### The router's firewall is the truth

What each role reaches is enforced by each site router's rules and the tailnet policy, both built in infra. `ROLE_ACCESS` in `src/lib/roles.ts` only describes them for the role map, so a change to one is a change to both.

### The router API is a versioned text contract

`/api/router/*` speaks plain text lines behind each site's router token, and the router agent parses it. Change it with a new `format` value, never by changing what an existing format means.

### A role write and its notice are one transaction

Every registry write a router must apply bumps the affected sites' `version` and publishes on `wifi_roles` inside the same transaction. The routers' long polls answer on that notice, so a write outside this path never reaches a router until the next version change.

### People set only their own device

On `/`, at any site, a signed-in person may give the device they are on their own role or make it a guest, and claim it when it is unowned. A Device owner may rename the devices they own and merge two of them; a merge never raises a role. Anyone signed in may ask for any role for a device they use or own; asking changes nothing until an admin approves. Every other change to roles, names, owners and reservations is an admin action.

### Infra path only

The app runs on the homelab cluster through infra `stacks/wifi`, never on Cloud, because the router and the London proxy reach it there. It keeps the default stack's rules for server-only code and additive migrations.

Working rules for agents live in AGENTS.md; this file holds only what a plan for this repo must respect.

**Version**: 1.2.0 | **Ratified**: 2026-12-12 | **Last Amended**: 2026-12-28
