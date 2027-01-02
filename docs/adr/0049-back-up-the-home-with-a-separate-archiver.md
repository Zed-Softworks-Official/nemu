# Back up the Home with a separate Archiver

Status: proposed. Amended by ADR-0053: the Restarter also restarts containers and takes the same host lock. Amended on 2026-12-30 by ADR-0054: the host lock gains an OS update job, so an OS update never overlaps a backup, a restore or an Update.

ADR-0013 takes a Home backup in Maintenance mode, which stops Commands for the whole backup. Nightly Cloud backups (ADR-0050) would pause the Home every night, so Home backups are taken live by a separate host daemon, the Archiver. It runs like the Updater (ADR-0033): its own systemd unit, and a Unix socket that only `nemu-core` mounts. The Updater installs it as part of the Release (ADR-0010). It has no fallback wrapper. A broken Archiver shows up as failed backups, and the next Release replaces it.

To take a backup, the Archiver blocks commissioning, removing and renaming Devices, takes an online PostgreSQL snapshot, and pauses one adapter at a time for the second or two it takes to copy that adapter's data directory. Commands to that adapter's Devices wait rather than fail. Commands, Automations and History keep running throughout.

The Backup key is a key pair. The Archiver holds only the public half and encrypts the archive as it streams it out, so no plaintext copy is staged and a compromised Archiver can make backups but not read them. For a Cloud backup, Core gets a short-lived upload URL from Convex and gives it to the Archiver, which never holds the Controller identity. For a local backup, the Archiver streams the encrypted archive to Core, which passes it to an Owner's Access Client over a Local link.

The Archiver also restores. Core gives it the private Backup key for that one restore. The Archiver enters Maintenance mode, replaces every store, restarts the Home and runs the health gate, bringing back the Home it replaced if the restore fails. It migrates a backup from an older Release forward. For a backup from a newer Release, the Owner is offered the chance to install that Release before restoring. The Archiver and the Updater share one host lock, so a backup, a restore and an Update never overlap. A scheduled backup that finds an Update running is skipped.

A restore stops `nemu-core`, so the Owner's request to restore can't get a normal answer (NEM-146). Core streams the file to the Archiver, which keeps a full copy and authenticates every chunk of it before it stops anything, then says when it has accepted it. Core answers the Owner that the restore started, the Owner's client reconnects, and it reads the outcome, which the Archiver keeps until the next restore. With the file, Core hands over what must outlive the Home it replaces: the Access Client tombstones, so an Access Client revoked after the backup stays revoked. They ride in the Home backup itself, not in the History backup.

### Treating a restored archive as untrusted

Decided in the NEM-144 review. The Backup key's public half is in every archive header, so anyone can encrypt an archive a Controller's own key opens. A restore runs as root and loads SQL into PostgreSQL as its superuser. So the archive is signed and the restore trusts none of its contents.

- **The signature.** An archive ends in a 64-byte Ed25519 signature by the Controller's identity key over `"nemu home backup signature v1" || SHA-256(every byte before it)`. The Archiver never holds the identity key: it hands Core the digest and Core signs it. The header names the identity key. The Archiver checks the signature before it stops anything. Core refuses a backup of this Controller unless it names this Controller's own identity key. It refuses another Controller's backup unless the key it names is the one its Controller ID derives from (ADR-0041).
- **Files.** The Archiver follows no link the archive makes: every directory on the way must be a real directory, and files open with `O_NOFOLLOW` and are created fresh. Setuid, setgid and sticky bits are dropped, and every entry belongs to whoever owns the store, not to the owner the archive names.
- **The dump.** `psql` runs it under `\restrict` with a random key, after the dump's own `\restrict` and `\unrestrict` lines are dropped, so no meta-command in the dump runs. This needs `psql` 16.10 or later, from the Release's pinned PostgreSQL image; an older one refuses the load.
- **Size.** Core and the Archiver both refuse a restore larger than any backup (4 GiB and a header's room) while it streams, before it fills a disk.
- **Interruptions.** The Archiver writes its restore journal before it enters Maintenance mode, so a restore whose journal can't be written changes nothing. Bringing the replaced Home back is safe to repeat: a store that didn't exist before is marked absent rather than forgotten. Every restore stages its file under its own name, and the Archiver discards any staged file at start. A backup records the adapter it paused before pausing it, and the Archiver resumes one left paused when it next starts. Docker can't pause a container that keeps restarting, so the backup stops that one for the copy and starts it again, with the same record. A refused restore never overwrites the outcome of the one running. A restore holds the host lock from the start of its upload, so nothing restarts the Controller under it. It gives the lock back when the upload breaks off or is silent for 3 minutes.

**What the signature doesn't stop.** The identity key is in the archive, because a restored Controller needs it. Anyone who can decrypt a backup (a former Owner's device with an old generation, or someone with an old Recovery Key) can therefore read the identity key and sign a forged archive for that Controller. That archive's SQL would run as PostgreSQL's superuser. The `\restrict` load and the file rules above limit what it can do outside the database. The format version stayed 1, since no archive had been released before the signature.

## Considered options

- **Core takes and encrypts the backup.** Rejected. Core can't pause containers, and giving it container control would undo the separation in ADR-0033.
- **The Updater takes the snapshot and Core encrypts it.** Rejected. The plaintext archive would sit in a staging directory between the two, and the Updater would grow a second job unrelated to Releases.
- **A symmetric Backup key held by the Archiver.** Rejected. Anything that can make backups could then read them.

## Consequences

- Maintenance mode now covers Updates and restores only.
- Two daemons can stop and start containers. The shared lock is what keeps them from colliding, and both must take it for every job that touches containers or stores.
- A backup records which Backup key generation can open it.
