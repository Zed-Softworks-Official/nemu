# Update the platform as one unit

Amended by ADR-0054: the operating system updates separately from the platform, and Nemu OS on the Raspberry Pi 5 is the only supported platform. The Ubuntu combinations below are no longer supported.

A Nemu updater will coordinate complete, versioned releases across the whole Controller platform. Stable is the default release channel, and Owners may opt a Home into Canary. Every release uses health validation and automatic rollback. Watchtower remains the interim mechanism until the host Updater in ADR 0028 replaces it. ADR-0033 defines how the Updater runs on the host. Watchtower does not update every service or coordinate their versions.

Public beta support covers the advertised Ubuntu 22.04 and 24.04 combinations on amd64, Raspberry Pi 4, and Raspberry Pi 5. Each advertised combination must pass installation, update, rollback, backup, restore, Matter, and Zigbee checks. Public-beta and later releases preserve Home identity and supported data through forward migrations and compatible restore paths.

Removing the beta waitlist also requires more than completing feature checkboxes. Nemu must have no known critical security defects and must pass its internet-outage, backup-and-restore, update-rollback, schema-migration, and complete supported-platform checks.

## Amended for Nemu OS

Amended on 2026-12-30 by ADR-0054. A Release still updates the whole Controller platform as one unit, but the platform no longer includes everything Nemu updates. OS releases ship beside Releases, on the same Release channel and with their own signed manifest. An OS update and an Update never run at the same time.

Nemu OS on the Raspberry Pi 5 is the only supported platform. The Ubuntu 22.04 and 24.04 combinations, amd64 and the Raspberry Pi 4 are dropped with no transition. The checks above (installation, update, rollback, backup, restore, Matter and Zigbee) now apply to Nemu OS on the Raspberry Pi 5, and so does the supported-platform check for removing the beta waitlist.
