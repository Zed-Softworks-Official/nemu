# Serve Update status from the Updater on the LAN

Status: proposed.

This amends ADR-0033 (Unix socket only) and the install order in ADR-0028. Amended by ADR-0044: the 6369 endpoint is plain HTTP for the app, the browser reads the same body over an Updater link that Core sets up and vouches for, and the shared certificate file, CORS and private-network-access headers are gone. The text below describes it as amended.

Amended on 2026-12-30 by ADR-0054: the status on 6369 also says whether an OS update is running, and its step. Nothing answers while the Controller itself restarts, the Updater included, so clients then show "Restarting" from what they last heard. Clients follow an OS update apart from an Update, with states, a result and a silence limit of its own.

Every Membership should be able to see that an Update is running, on the dashboard and on mobile, including during the part of the Update when Core is paused or being recreated and can't answer. The Updater is the only process that stays up for the whole Update, so it owns the Update record: kind, current step, step progress, target Platform version, start time, and the Update result. Core reads that record over the existing Unix socket and serves it, with Owner-only details, as Controller requests over Local links and Relay.

The Updater also serves the same status on its own LAN port, 6369, without authentication. The body says only whether an Update is running, its kind, its step, and the step's progress, and the step and progress of an OS update that is running. It carries no Platform version, reason, or Home data, so the copying steps report a percentage rather than bytes of Home data. The app reads it over plain HTTP on TCP 6369. The browser can't read plain HTTP from `app.nemu.sh`, so it reads the same body over an Updater link: a WebRTC data channel to the Updater on UDP 6369, host candidates only. The browser opens one while Core is up and it already has a Local link to Core: Core passes the browser's offer to the Updater over the Unix socket and vouches for the Updater's answer in its own signed response, so the link stays open while Core is paused or recreated. The Updater accepts offers only from its socket and needs no long-lived key or certificate of its own. Both readers poll; the Updater pushes nothing. The HTTP endpoint serves a capped number of connections, each for at most a fixed time from accept to answer, because it runs in the root process. Clients on the LAN check the status when Core stops answering during an Update they know about, and when they first connect.

The Updater now pulls a Release's images before it enters Maintenance mode. A failed pull refuses the Release without touching the Home, and Maintenance mode covers only the snapshot, recreating services, and the health gate.

## Considered options

- **Clients guess from silence.** A client remembers the last Update it saw and shows "restarting" while Core is unreachable. This is kept as the fallback for Relay clients. Rejected for the LAN, because a client that connects during the gap sees only "unreachable".
- **Core publishes Update state to Convex.** Rejected by the privacy rules: Convex holds no readable Home state.
- **The Updater takes over port 6368 while Core is down.** Rejected. It would race Core for the port every time Core starts.
- **The Updater gets its own certificate through Convex.** Rejected. That needs a second CSR and key for the same hostname. ADR-0044 later removed LAN certificates altogether.
- **The Updater serves HTTPS with a copy of Core's LAN certificate.** This shipped first, and ADR-0044 replaced it when LAN certificates went away.
- **Give the Updater a Relay identity.** Rejected. It would put a Controller key in a second network-facing process, only to cover a gap of a few minutes.

## Consequences

- The Updater listens on TCP and UDP 6369. Both are read-only and serve only the step of an Update or an OS update. Installs, rollbacks, and Release channel changes still reach the Updater only through Core.
- The Updater holds no long-lived key. The browser trusts an Updater link because Core signed its answer, DTLS fingerprint included.
- A browser opened while Core is already down for an Update can't open an Updater link, so it shows "Restarting…" until Core answers (ADR-0044).
- Relay clients still can't see the step while Core is down. After 45 minutes without hearing from the Controller they show "Controller unreachable". During an OS update that is 30 minutes, on a Local link too: the trial guard's 10 minutes, the health gate's 8 and a margin of 12.
- An OS update takes over the screen only from the moment the services stop, because the Home works while it downloads. A device that asked for it with Install now shows it from the start. The Updates section shows a download that nobody asked for.
- A phone that slept through a restart listens for a minute before it shows "Controller unreachable", because the limit may have passed while it couldn't hear anything.
- An Owner sees that an OS update fell back until they dismiss it on that device. The Updater removes the result when it starts to download the next OS release, and the notice goes with it.
