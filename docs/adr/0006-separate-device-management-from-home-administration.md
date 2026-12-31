# Separate Device management from Home administration

Amended by ADR-0054: on Nemu OS, Owners manage the Controller's own network. The last two sentences about host networking below no longer apply.

Members and Owners can commission, control, and remove Devices, and can create, rename, assign, and delete Rooms. Deleting a Room moves its Devices, and the Components assigned to it, to one chosen Room or to No Room in the same step (ADR-0029), so it is everyday housekeeping rather than administration. Only Owners can manage Memberships and Access Clients, change networking, install updates, restore backups, configure Relay access, and inspect detailed Controller health metrics. Members see service and Device availability without access to host, database, or storage details.

All Owners are peers. An Owner can revoke any Access Client and manage any Membership, but cannot remove or demote the last Owner. Members can revoke only their own Access Clients or leave the Home.

Relay exposes the same authorized operations as LAN access. Protocols may still require physical proximity. Network changes, updates, and restores use staged operations with validation and automatic rollback.

Networking administration covers Nemu settings and IoT networks, including Relay, Controller addressing and certificates, Zigbee, Matter, and commissioning. Nemu does not manage the Ubuntu host's Wi-Fi, Ethernet, DNS, or static IP configuration. Host networking belongs to a future Nemu-managed appliance.

## Amended health visibility

Amended on 2026-11-30 for the System page. Every Membership can read Controller health metrics, including host temperature, CPU, memory, storage, database size, service status, and the Controller's Relay and Convex links. Members use them to check whether something is broken, and they contain no Device identifiers, Commands, Device state, or secrets. Health actions stay Owner-only: installing, rolling back, changing the Release channel, exporting a Support bundle, and reading the Diagnostic log.

## Amended host networking

Amended on 2026-12-30 by ADR-0054. Nemu OS is the Nemu-managed appliance this ADR left host networking to. Owners manage the Controller's own network, which starts with Controller Wi-Fi: joining a Wi-Fi network and forgetting it. Members can't change it. A change is staged, and the Controller returns to the old connection by itself unless the Owner's client reaches it again and confirms. In the first version a change needs a Local link, so it is an exception to Relay exposing the same operations. Addresses come from DHCP, and static addresses and DNS settings are left out.
