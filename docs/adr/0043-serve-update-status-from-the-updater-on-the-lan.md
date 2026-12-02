# Serve Update status from the Updater on the LAN

Status: proposed.

This amends ADR-0033 (Unix socket only) and the install order in ADR-0028. ADR-0044 amends it: the 6369 endpoint is plain HTTP for the app, the browser reads the same body over a WebRTC link to the Updater that Core sets up and vouches for, and the shared certificate file, CORS and private-network-access headers are gone.

Every Membership should be able to see that an Update is running, on the dashboard and on mobile, including during the part of the Update when Core is paused or being recreated and can't answer. The Updater is the only process that stays up for the whole Update, so it owns the Update record: kind, current step, step progress, target Platform version, start time, and the Update result. Core reads that record over the existing Unix socket and serves it, with Owner-only details, through its authenticated API over LAN and Relay.

The Updater also serves a read-only HTTPS endpoint on its own LAN port (6369). It needs no authentication and returns only whether an Update is running, its kind, its step, and the step's progress. It returns no Platform version, reason, or Home data, so the copying steps report a percentage rather than bytes of Home data. It serves a capped number of connections, each for at most a fixed time from accept to answer, because it runs in the root process. Clients on the LAN check it when Core stops answering during an Update they know about, and when they first connect. The endpoint uses the Controller's existing LAN certificate. Core stores that certificate and its key in PostgreSQL, which the Updater pauses during an Update, so Core copies both to a file in the `run/` directory it shares with the Updater. Core runs unprivileged, so the Updater creates a subdirectory there that only Core's user can open, and Core writes the file (mode 0600) when it loads or renews the certificate and again on each TLS sync round if the copy is missing or out of date. The Updater reads it as root. Without that file, the Updater doesn't serve the endpoint.

The Updater now pulls a Release's images before it enters Maintenance mode. A failed pull refuses the Release without touching the Home, and Maintenance mode covers only the snapshot, recreating services, and the health gate.

## Considered options

- **Clients guess from silence.** A client remembers the last Update it saw and shows "restarting" while Core is unreachable. This is kept as the fallback for Relay clients. Rejected for the LAN, because a client that connects during the gap sees only "unreachable".
- **Core publishes Update state to Convex.** Rejected by the privacy rules: Convex holds no readable Home state.
- **The Updater takes over port 6368 while Core is down.** Rejected. It would race Core for the port every time Core starts.
- **The Updater gets its own certificate through Convex.** Rejected. That needs a second CSR and key for the same hostname, and Core would no longer be the only process that talks to Convex about certificates.
- **Give the Updater a Relay identity.** Rejected. It would put a Controller key in a second network-facing process, only to cover a gap of a few minutes.

## Consequences

- A second local process, the Updater, now holds the LAN TLS key. It stays on the Controller host, so hard rule 5 holds.
- The Updater listens on a network port. That port is read-only and LAN-only, and it serves only the Update step. Installs, rollbacks, and Release channel changes still reach the Updater only through Core.
- The 6369 endpoint allows the same origins and private-network access as Core's LAN API, because the dashboard calls it from `app.nemu.sh`. It sends no credentials, so it allows neither credentials nor the `Authorization` header.
- Relay clients still can't see the step while Core is down. After 45 minutes without hearing from the Controller they show "Controller unreachable".
