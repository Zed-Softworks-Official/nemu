# Back up the Home with a separate Archiver

Status: proposed.

ADR-0013 takes a Home backup in Maintenance mode, which stops Commands for the whole backup. Nightly Cloud backups (ADR-0050) would pause the Home every night, so Home backups are taken live by a separate host daemon, the Archiver. It runs like the Updater (ADR-0033): its own systemd unit, and a Unix socket that only `nemu-core` mounts. The Updater installs it as part of the Release (ADR-0010). It has no fallback wrapper. A broken Archiver shows up as failed backups, and the next Release replaces it.

To take a backup, the Archiver blocks commissioning, removing and renaming Devices, takes an online PostgreSQL snapshot, and pauses one adapter at a time for the second or two it takes to copy that adapter's data directory. Commands to that adapter's Devices wait rather than fail. Commands, Automations and History keep running throughout.

The Backup key is a key pair. The Archiver holds only the public half and encrypts the archive as it streams it out, so no plaintext copy is staged and a compromised Archiver can make backups but not read them. For a Cloud backup, Core gets a short-lived upload URL from Convex and gives it to the Archiver, which never holds the Controller identity. For a local backup, the Archiver streams the encrypted archive to Core, which passes it to an Owner's Access Client over a Local link.

The Archiver also restores. Core gives it the private Backup key for that one restore. The Archiver enters Maintenance mode, replaces every store, restarts the Home and runs the health gate, bringing back the Home it replaced if the restore fails. It migrates a backup from an older Release forward. For a backup from a newer Release, the Owner is offered the chance to install that Release before restoring. The Archiver and the Updater share one host lock, so a backup, a restore and an Update never overlap. A scheduled backup that finds an Update running is skipped.

A restore stops `nemu-core`, so the Owner's request to restore can't get a normal answer (NEM-146). Core streams the file to the Archiver, which keeps a full copy and authenticates every chunk of it before it stops anything, then says when it has accepted it. Core answers the Owner that the restore started, the Owner's client reconnects, and it reads the outcome, which the Archiver keeps until the next restore. With the file, Core hands over what must outlive the Home it replaces: the Access Client tombstones, so an Access Client revoked after the backup stays revoked. They ride in the Home backup itself, not in the History backup.

## Considered options

- **Core takes and encrypts the backup.** Rejected. Core can't pause containers, and giving it container control would undo the separation in ADR-0033.
- **The Updater takes the snapshot and Core encrypts it.** Rejected. The plaintext archive would sit in a staging directory between the two, and the Updater would grow a second job unrelated to Releases.
- **A symmetric Backup key held by the Archiver.** Rejected. Anything that can make backups could then read them.

## Consequences

- Maintenance mode now covers Updates and restores only.
- Two daemons can stop and start containers. The shared lock is what keeps them from colliding, and both must take it for every job that touches containers or stores.
- A backup records which Backup key generation can open it.
