# Restart down services with a separate Restarter

Status: proposed. Amended on 2026-12-30 by ADR-0054: the host lock gains an OS update job. While it holds the lock, automatic restarts wait and a manual restart is refused, as for an Update.

This amends ADR-0049, which says only the Updater and the Archiver stop and start containers.

Docker and systemd already restart a Controller service that exits. They don't notice one that is running but has stopped answering, and an Owner without host access can't restart anything. A separate host daemon, the Restarter, does both: it restarts hung services by itself, and restarts a down service when an Owner asks. It runs like the Archiver: its own systemd unit, and a Unix socket that only `nemu-core` mounts. The Updater installs it as part of the Release (ADR-0010). It has no fallback wrapper, and the health gate doesn't wait for it: a broken Restarter shows as down on the System page, and the next Release replaces it.

The Restarter acts only on a fixed list of Controller services that comes with its Release, and never on a name a caller supplies. Every Controller service is on the list except the Restarter itself, which systemd restarts after a crash. The Relay link and Convex link are connections, not services, so they aren't on it.

**Automatic restarts.** The Restarter decides for itself that a service is down, from container state, host sockets and Core's local health endpoint, because Core may be the service that is down. A status it can't read is unknown, not down. It restarts only a hung service. It leaves a crash-looping service to Docker or systemd, which also covers a Home with no Zigbee radio, and it leaves a service that someone stopped on the host alone. It restarts a service after 5 continuous minutes down, tries again after 15 minutes and then 45, and stops after three failed attempts until the service recovers or an Owner asks. When the MQTT broker or PostgreSQL is down it restarts that first, and the count starts again for the services that depend on it. There is no setting to turn this off.

**Manual restarts.** Only an Owner can ask, over a Local link or the Relay, and only for a service that is down, whether it is hung, crash-looping or stopped. Core enforces both. Core and PostgreSQL can't be restarted this way: every Controller request passes through Core, which reads PostgreSQL to check the Access Client, so no request arrives while either is down.

**The host lock.** The Restarter takes the lock the Updater and the Archiver share, and never breaks it. While an Update, a Home backup or a Home restore runs, automatic restarts wait and count the time down afresh afterwards, and a manual restart is refused with the reason.

**Records.** A manual restart writes an Audit record. An automatic one doesn't, because nobody made it and PostgreSQL may be down. The Restarter keeps the latest restart of each service, and every Membership can read it.

## Considered options

- **The Updater restarts services.** Rejected. It already runs as root and controls Compose and systemd, but it stays responsible only for installing Releases (ADR-0042), and it couldn't restart itself when it hangs.
- **Core restarts services.** Rejected. It would need the Docker socket, which is root-equivalent, and it couldn't restart itself.
- **Manual restarts only.** Rejected. No request can reach a Home whose Core or PostgreSQL is hung.
- **Restart every down service automatically.** Rejected. It wouldn't help a crash loop, and it would fight whoever stopped a service on the host.

## Consequences

- A third root daemon controls containers. Its fixed list and single operation limit what a compromised Core can ask of it.
- A job that hangs while holding the host lock blocks restarts, including of the service that hung. That needs a restart on the host, because breaking the lock could corrupt a restore.
- While Core is down, the Restarter can't tell whether an adapter answers, so adapters aren't restarted until Core is back.
- A new Controller service has to be added to the Restarter's list in the Release that ships it.
