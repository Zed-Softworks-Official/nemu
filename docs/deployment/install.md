# Install Nemu on Ubuntu Server

Nemu’s controller runs as a Docker Compose stack on hardware you own, kept current by the host **Updater**. The supported host OS is **Ubuntu Server LTS** (22.04 or 24.04) on **amd64** or **arm64** (including Raspberry Pi 4/5 with Ubuntu Server). The installer requires systemd.

## One-liner

No env vars are required for Nemu’s servers. The installer bakes the production Convex site URL. There is no shared secret: the Controller registers its own identity key with Convex and proves it holds the key by signing a Convex challenge, and Convex binds each Controller ID to the first key that registers it.

```bash
curl -fsSL https://get.nemu.sh | sudo sh
```

That installs the newest **Stable** Release. To start a new Home on **Canary** instead:

```bash
curl -fsSL https://get.nemu.sh | sudo NEMU_CHANNEL=canary sh
```

The installer refuses with a clear message when the chosen channel has no published Release. Nothing on the host changes.

Inspect the script before running:

```bash
curl -fsSL https://get.nemu.sh
```

### Optional overrides

`sudo` resets the environment, so installer variables must be passed to `sh`, not `curl`. Use these for a custom/self-hosted Convex deployment or a different controller name:

```bash
curl -fsSL https://get.nemu.sh | sudo \
  NEMU_CONVEX_SITE_URL=https://YOUR_DEPLOYMENT.convex.site \
  NEMU_CONTROLLER_NAME=Home \
  sh
```

`CONVEX_URL` (the Convex client URL) is accepted as an alias; `*.convex.cloud` is rewritten to `*.convex.site`. Flags also work, and survive `sudo` even when env vars do not:

```bash
curl -fsSL https://get.nemu.sh | sudo sh -s -- \
  --force \
  --convex-url=https://YOUR_DEPLOYMENT.convex.cloud \
  --controller-name=Home
```

| Variable / flag                                            | Purpose                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| `NEMU_CLERK_ISSUER` / `--clerk-issuer`                     | Override the Clerk issuer (Frontend API URL, default: Nemu prod `https://clerk.nemu.sh`), the same value as Convex's `CLERK_JWT_ISSUER_DOMAIN`. Core verifies Accounts against it during pairing. Kept in `.env` on re-runs |
| `NEMU_CONVEX_SITE_URL` / `--convex-url`                    | Override Convex HTTP site URL (default: Nemu prod); relay derives `.convex.cloud` |
| `CONVEX_URL`                                               | Alias for the Convex deployment URL (`.cloud` → `.site`)           |
| `NEMU_CONTROLLER_NAME` / `--controller-name`               | Display name (default `Home`)                                      |
| `NEMU_ZIGBEE_DEVICE` / `--zigbee-device`                   | Pins the Zigbee coordinator to one host serial path, such as `/dev/ttyAMA0` for a radio on the board's own serial port. Kept in `.env`. Unset, the Updater finds a USB coordinator (see [Zigbee coordinator](#zigbee-coordinator)) |
| `NEMU_CHANNEL` / `--channel`                               | Release channel for a new Home: `stable` (default) or `canary`. An existing Home keeps its channel |
| `NEMU_FORCE=1` / `--force`                                 | Re-run on an existing `/opt/nemu` (keeps `.env`, Home data, and the Release) |

## What gets installed

Under `/opt/nemu`:

- `docker-compose.yml` and `mosquitto/mosquitto.conf` — stack files from the signed Release. Every image is pinned by digest: mosquitto, zigbee2mqtt, `nemu-matter`, postgres, `nemu-core`, valkey. Each service's Docker log is capped (`json-file`, 10 MB per file, 3 files), so logs can't fill the disk
- `.env` — Postgres, Valkey and MQTT passwords and Convex settings. The installer writes them
- MQTT: Core, zigbee2mqtt and `nemu-matter` each log in to Mosquitto as their own user, and each adapter reaches only its own topics (ADR-0019). Anonymous connections are refused. The passwords are in `.env` (`MQTT_CORE_PASSWORD`, `MQTT_ZIGBEE2MQTT_PASSWORD`, `MQTT_MATTER_PASSWORD`) and never leave the Controller: backups leave them out, and restoring a Home gives every user a new password. The installer writes them when it installs a Home.
- `zigbee2mqtt/configuration.yaml` — seeded on first install, then left alone
- `docker-compose.override.yml` — maps the Zigbee coordinator into Zigbee2MQTT. The Updater writes it while a coordinator is attached and removes it when there is none
- `volumes/postgres`, `volumes/matter`, `mosquitto/data` — Home data, as bind mounts so the Updater can snapshot them
- `updater/` — the Updater wrapper, installed Updater binaries, the pinned release-signing key, the installed Release (`installed-release.json`), and the Update window Core last told the Updater (`update-window.json`)
- `log-reader/nemu-logs` — the Log reader binary from the Release
- `archiver/nemu-archiver` — the Archiver binary from the Release
- `restarter/nemu-restarter` — the Restarter binary from the Release
- `restarter/state.json` — the latest restart of each service, and how many automatic restarts in a row failed
- `run/updater.sock` — the Updater control socket
- `run/logs.sock` — the Log reader socket
- `run/archiver.sock` — the Archiver socket
- `run/restarter.sock` — the Restarter socket

Core also keeps the Health trend journal (`NEMU_HEALTH_TREND_JOURNAL_PATH`) on the Docker named volume `core-data`, outside `/opt/nemu`, so a Rollback doesn't revert the last 24 hours of Controller health readings and a Home backup doesn't carry them. Core reads the host's CPU temperature and uptime from the `/sys` and `/proc` Docker already shows it, and the hardware model through a read-only mount of `/sys/firmware` (at `/run/nemu-host/firmware`). It measures the disk that holds PostgreSQL's data through a read-only mount of `volumes/postgres` (at `/run/nemu-host/postgres`, set as `NEMU_POSTGRES_DATA_DIR`).

Outside `/opt/nemu`, it installs `nemu-updater.service`, `nemu-logs.service`, `nemu-archiver.service` and `nemu-restarter.service` (systemd), and `/etc/avahi/services/nemu.service`, which advertises the Controller by mDNS as `_nemu._tcp` on port 6368 with its `controllerId` in a TXT record. The mobile app browses for it to find a Controller to claim, pair with or control, identifies it over `/api/identify`, then opens its Local link, a WebSocket to `ws://<address>:6368/link`. On a network that blocks mDNS, the person types the Controller's IP address in the app instead; it stays on the phone. The installer installs and enables `avahi-daemon` if it is missing; avahi also answers for `<hostname>.local`, so a host named `nemu` is reachable as `nemu.local`. Docker Engine and the Compose plugin are installed from Docker’s official Ubuntu apt repository if missing, and `jq` and `openssl` from Ubuntu’s.

Before anything from a Release runs, the installer downloads the channel manifest from `https://get.nemu.sh/releases/<channel>.json` and verifies its ed25519 signature with OpenSSL against the release key. That key is pinned in the script, or the Home's own pin on a re-run. The Updater checks it again before laying the Release down.

## Matter

Matter-over-Wi-Fi support is on by default and needs no extra hardware: the
`nemu-matter` service runs host-networked (Matter requires mDNS and IPv6),
and new devices are commissioned over the host's Bluetooth adapter. The
adapter is built on matter.js, which drives Bluetooth directly over HCI
([container requirements](matter-ble.md), not yet verified on hardware).
The installer installs and enables BlueZ when the Bluetooth service is not
already active, and warns if it still cannot start (or if IPv6 is disabled).
`nemu-matter` runs as uid 1000; the installer chowns `/opt/nemu/volumes/matter`
so the process can write its fabric store.

Pair from the dashboard: **Add Device → Matter**, then scan the
device's QR code or enter its 11-digit pairing code. For devices that join
Wi-Fi during setup, the wizard asks for the 2.4 GHz home network; credentials
stay on the controller. If pairing fails, put the device back in pairing
mode, keep it near the controller, and try again on 2.4 GHz — not 5 GHz.
A multi-outlet power strip appears as one smart-strip device; opening it
lets you manage each outlet. Forgetting the strip unpairs the whole device.
The only internet traffic Matter adds is DCL certificate attestation during
commissioning.

## Claim the Controller

A new Controller has no Owner. For 30 minutes after it first registers it has an open **Claim window**: the first signed-in Account to pair from the Home network becomes its Owner, with no code. The installer prints a claim link, `https://app.nemu.sh/setup?controller=<Controller ID>`, and the time the window closes, then waits and prints which Account claimed the Home. If that isn't you, an OS-level reset undoes the claim.

If the window closed before anyone claimed the Controller, unplug the Controller, wait ten seconds and plug it in again. An unclaimed Controller opens a fresh 30-minute window once after each restart of the whole machine, and the Audit log records it. A Service restart of Core, a crash or an Update doesn't open one, and neither does restarting a Controller that is already claimed.

Developers can also open the window, or check who claimed the Controller, from the host:

```bash
docker compose -f /opt/nemu/docker-compose.yml exec nemu-core nemu-core claim open
docker compose -f /opt/nemu/docker-compose.yml exec nemu-core nemu-core claim status
```

A claimed Controller refuses `claim open` and any further claim. Over the LAN, `/api/identify` says only whether the Controller is claimable, never who claimed it.

Controller API: `http://<host-ip>:6368`, plain HTTP. It serves only `/api/health`, `/api/identify`, and the app's Local link at `ws://<host-ip>:6368/link`; anything else answers `protocol_mismatch`, telling an older app to update. The browser reaches Core over a WebRTC Local link on UDP 6368, whose setup offers pass through Convex (ADR-0044). Access Clients seal every request end to end, so Core holds no TLS certificate. Pair from [https://app.nemu.sh](https://app.nemu.sh).

`nemu-core` runs with host networking, so it offers its real LAN addresses for WebRTC and binds 6368 directly on the host. It reaches PostgreSQL (port 6370), Valkey (port 6371) and Mosquitto on `127.0.0.1`, where they publish their ports on loopback only. Valkey is Core's memory-only cache (ADR-0051): it saves nothing to disk, so backups and Rollback snapshots leave it out, and Core keeps working from PostgreSQL while it's down.

Update status: `http://<host-ip>:6369`, served by the host Updater. It is read-only and unauthenticated, and returns only whether an Update is running, its kind, its step and the step's progress, so the app can follow an Update while Core restarts (ADR-0043). While an OS update runs, `osUpdate` gives its step and progress. The browser reads the same status over a WebRTC link to the Updater on UDP 6369, which only Core can set up (ADR-0044). If a firewall restricts the host, open TCP and UDP 6368 (Core) and TCP and UDP 6369 (the Updater) to the LAN.

## Updates

A Home installs one **Release** at a time from its **Release channel**. A Release is a signed manifest naming the Platform version, the digest of every service image, the stack files, and the Updater, Log reader, Archiver and Restarter binaries. Moving the `:latest` or `:canary` image tags does not update a Home.

The Updater runs on the host as `nemu-updater.service`, outside the compose stack. systemd starts the Updater wrapper, which runs the installed Updater binary as a daemon. If that binary fails its startup check or exits three times within a minute, the wrapper starts the previous one. The daemon:

- checks the Home's channel every hour and installs a newer Release on its own;
- answers Owner requests from dashboard Settings (status, install now, roll back, switch channel) on the Unix socket `/opt/nemu/run/updater.sock`. Only `nemu-core` mounts that socket, and Core refuses Members. There is no TCP port or token.

An install enters maintenance mode, snapshots Home data, replaces stack files, recreates only the services whose digest, mounted files, or compose definition changed, and waits for Core to stay healthy. If the health gate fails, the Home returns to the previous Release as a whole. An Owner can roll back the last Release once while its snapshot is kept. Switching to a channel with an older Release saves the choice and installs nothing until that channel publishes something newer.

```bash
systemctl status nemu-updater
journalctl -u nemu-updater -f
```

### Zigbee coordinator

The Updater looks for a USB coordinator in `/dev/serial/by-id` every minute, so one can be plugged in before, during or after the install. It maps the coordinator into Zigbee2MQTT in `docker-compose.override.yml` and recreates that container only when the coordinator is new, has moved to another kernel name, or was plugged in again.

- With no coordinator attached, the System page says so. That is different from an attached coordinator whose Zigbee service is down.
- With two or more USB serial devices and no coordinator known yet, the Updater maps none, and the System page says it can't tell which one is the coordinator. Unplug them all, wait two minutes, then plug in only the coordinator. Devices plugged in after that never take its place.
- To pin a path, set `NEMU_ZIGBEE_DEVICE` in `/opt/nemu/.env`. A radio on the board's own serial port, and a board that shows up as two serial devices, need this.
- The Updater leaves a `docker-compose.override.yml` it did not write alone, and a coordinator that `zigbee2mqtt/configuration.yaml` reaches over the network. An older installer wrote both that file and `NEMU_ZIGBEE_DEVICE`: delete the file and the line to let the Updater find the coordinator.

Zigbee2MQTT works out the coordinator's type from its USB name. For one it doesn't know, set `serial.adapter` in `zigbee2mqtt/configuration.yaml`.

### Log reader

The Log reader runs on the host as `nemu-logs.service` and lets Owners read each Controller service's log on the dashboard and on mobile (ADR-0042). It runs as root, because reading Docker's logs and journald takes root, in [a sandbox](#the-sandbox-of-the-log-reader-archiver-and-restarter), and it reads only the logs of Core, PostgreSQL, Mosquitto, Zigbee, Matter, the Updater, the Archiver, the Restarter, and itself. It redacts every line before the line leaves it. It listens on the Unix socket `/opt/nemu/run/logs.sock`, owned by `nemu-core`'s user (uid 10001) with mode 0600. `nemu-core` reaches it through the `./run` mount that only it has, with `NEMU_LOG_READER_SOCKET` set in the compose file. There is no TCP port. Nemu stores no Service log of its own; Docker keeps the capped logs above, and journald keeps the Updater's, the Archiver's, the Restarter's and the Log reader's. Docker applies a log cap when it creates a container, and only the stack files of a Home's Release carry the caps. An install recreates every service whose compose definition changed, so a Release that changes a cap applies it.

Each Release carries the Log reader binary for both architectures, beside the Updater binary. The installer installs it and enables `nemu-logs.service`, and so does a re-run on an existing Home. After that, the Updater replaces the binary with each Release. Before the health gate it writes and enables `nemu-logs.service` the same way the installer does, and restarts it when the binary or the unit changed or the Log reader wasn't answering, so a Home that never re-ran the installer gets the service too. The gate waits for the Log reader's socket to answer, so a Release whose Log reader doesn't start rolls back, and the Log reader returns to the previous binary with it.

```bash
systemctl status nemu-logs
journalctl -u nemu-logs -f
```

Zigbee devices stay on the radio across an install; Core rebuilds live state from MQTT. The Zigbee configuration the installer seeds sets `availability: enabled: true`, so mains-powered devices are pinged after Core restarts.

### Archiver

The Archiver runs on the host as `nemu-archiver.service` and takes, encrypts and restores Home backups while the Home keeps running (ADR-0049). It runs as root, because it pauses adapter containers (or stops one that keeps restarting, which Docker can't pause) and reads the Home's stores, in [a sandbox](#the-sandbox-of-the-log-reader-archiver-and-restarter). It listens on the Unix socket `/opt/nemu/run/archiver.sock`, owned by `nemu-core`'s user (uid 10001) with mode 0600. `nemu-core` reaches it through the `./run` mount that only it has. There is no TCP port, and no fallback wrapper: a broken Archiver shows up as failed backups and as a down Archiver on the System page, where Owners can also read its Service log, and the next Release replaces it. The Archiver and the Updater share one host lock, so a backup, a restore, an Update and an OS update never overlap.

Each Release carries the Archiver binary for both architectures. The installer installs it and enables `nemu-archiver.service`, and so does a re-run on an existing Home. After that, the Updater replaces the binary with each Release, writes and enables the unit the same way the installer does, and restarts it when the binary or the unit changed. Unlike the Log reader, the health gate doesn't wait for the Archiver. A Release that rolls back brings back the previous Archiver binary. A Release from before the Archiver leaves it alone.

```bash
systemctl status nemu-archiver
journalctl -u nemu-archiver -f
```

### Restarter

The Restarter runs on the host as `nemu-restarter.service` (ADR-0053). It runs as root, because restarting containers and systemd units takes root, in [a sandbox](#the-sandbox-of-the-log-reader-archiver-and-restarter). It listens on the Unix socket `/opt/nemu/run/restarter.sock`, owned by `nemu-core`'s user (uid 10001) with mode 0600. `nemu-core` reaches it through the `./run` mount that only it has, with `NEMU_RESTARTER_SOCKET` set in the compose file. There is no TCP port, and no fallback wrapper: a broken Restarter shows as down on the System page, where Owners can also read its Service log, and the next Release replaces it.

An Owner restarts a down service from the System page. Core checks the Account and that the service is down, writes an Audit record, and asks the Restarter. The Restarter runs `docker compose restart` or `systemctl restart` for the service, which also starts a stopped one, and then waits up to 2 minutes for the service to answer. It acts only on its fixed list: the MQTT broker, Valkey, Zigbee, Matter, the Updater, the Log reader and the Archiver. An Owner can't restart Core or PostgreSQL, because no request reaches the Home while either is down. The Restarter runs one restart at a time under the host lock it shares with the Updater and the Archiver, so it refuses while an Update, an OS update, a Home backup or a Home restore runs, and in Maintenance mode. It keeps the latest restart of each service in `/opt/nemu/restarter/state.json`, and every Membership sees it on the System page.

The Restarter also restarts a service by itself when the service is running but has stopped answering. This covers the whole list above, and Core and PostgreSQL too. It looks at each service every 15 seconds, and it doesn't need Core for that. No setting turns this off.

- It restarts a service that has been down for 5 minutes without a break. If that doesn't help, it tries again after 15 minutes, and once more after 45. Then it stops, and the System page says so. It starts over once the service answers or an Owner restarts it.
- It leaves a service that keeps crashing to Docker or systemd. It leaves a service alone that someone stopped on the host.
- A status it can't read doesn't count as down. It learns from Core whether Zigbee and Matter answer, so it doesn't restart them while Core is down or can't reach the MQTT broker.
- When the MQTT broker, PostgreSQL or Core is down, it restarts that one first. The 5 minutes start again for the services that depend on it.
- It restarts nothing during an Update, an OS update, a Home backup or a Home restore, or in Maintenance mode. Afterwards the 5 minutes start again.
- After the Restarter itself restarts, it remembers the failed tries and waits the full time again before the next one.

An automatic restart writes no Audit record. The System page shows it as automatic, and the Restarter's log says why it happened.

If the Restarter itself is down, restart it on the Controller:

```bash
sudo systemctl restart nemu-restarter
```

Each Release carries the Restarter binary for both architectures, and the installer and the Updater install it the way they install the Archiver. The health gate doesn't wait for it. A Release that rolls back brings back the previous Restarter binary. A Release from before the Restarter leaves it alone.

```bash
systemctl status nemu-restarter
journalctl -u nemu-restarter -f
```

### The sandbox of the Log reader, Archiver and Restarter

systemd runs each of the three in a sandbox. Its settings are in the units, which first start, the installer and the Updater write alike. Each one sees the host's files as read-only, apart from the paths below and a `/tmp` of its own, and sees no home directories, devices or other processes. It can't load kernel modules, gain privileges or make namespaces, and it gets only the system calls of an ordinary service.

| | Writes | Network | Capabilities |
| --- | --- | --- | --- |
| Log reader | `/opt/nemu/run` | none | `CAP_CHOWN` |
| Archiver | `/opt/nemu` | any, for uploads | `CAP_CHOWN`, `CAP_DAC_OVERRIDE` |
| Restarter | `/opt/nemu/run`, `/opt/nemu/restarter`, `/opt/nemu/updater` | this host only | `CAP_CHOWN`, `CAP_DAC_OVERRIDE` |

The sandbox limits what a bug in one of them can damage by accident, and what an attacker finds at hand. It doesn't hold an attacker who runs their own code in one: all three reach the Docker socket, and whoever does can start a container with full access to the host. The Restarter can also ask systemd for anything. The Updater has no sandbox, because it writes units and programs across the host.

The Updater compares the three units with its own when it starts and after each of its regular checks, and rewrites and restarts the ones that differ. It waits for a running backup, restore or restart, and does nothing in Maintenance mode. Put a local change in a drop-in (`systemctl edit nemu-logs`), because the unit itself is overwritten.

```bash
systemd-analyze security nemu-logs nemu-archiver nemu-restarter
```

A re-run on a Home that is already on a Release refreshes the wrapper, `.env`, and the service. It does not change the Release or the channel. Switch channel in dashboard Settings.

## Publishing a Release (maintainers)

This is how Homes receive updates. A Home runs the Updater binary from its own Release, so the first Release that carries a given Updater change has to be installed by the previous Updater, or by the installer. The previous Updater skips a host daemon it doesn't know. The new Updater installs a missing one, and starts its unit, when it starts and again in its hourly check. It takes the binary from the channel manifest, and only while that manifest is for the installed Platform version. It waits for the host lock and does nothing in maintenance mode.

The manifest carries the Log reader binaries as the stack files `log-reader/amd64.base64` and `log-reader/arm64.base64`, the Archiver binaries as `archiver/amd64.base64` and `archiver/arm64.base64`, and the Restarter binaries as `restarter/amd64.base64` and `restarter/arm64.base64`, not as new fields. Every Updater since 0.1.0 rejects a manifest field it doesn't know, but it skips a stack file path it doesn't know and never writes one to disk.

Merging to `canary` publishes nothing by itself. Every night at about 21:00 Pacific time, [**Nightly Release**](../../.github/workflows/nightly-release.yml) starts **Publish Release** on `canary`. If something a Home installs differs from the newest Release candidate or promoted Release, that run publishes the next Release candidate, such as `0.1.4-canary.1`. What a Home installs is `platform/`, `infra/prod/`, and the other paths in [`scripts/platform-paths.sh`](../../scripts/platform-paths.sh). After a day of dashboard-only, marketing-only, or Convex-only merges, the run skips the publish. Vercel and Convex deploy on their own.

A Canary build waits for the [release tests](../../.github/workflows/release-tests.yml): the Rust workspace, the migrations and database code, the install and publish scripts, and the Matter adapter. When one fails, the run publishes nothing, GitHub emails the author of the schedule, and the next night tries again with whatever is on `canary` by then. Pull requests don't run these tests. To run them on a branch, start **Actions → Release tests**.

GitHub runs the schedule from `master`, so a change to `nightly-release.yml` takes effect after the next promotion. Everything that it starts runs from `canary`.

The workflow builds the Nemu images, freezes every service image at a digest, signs the Canary manifest, tags those images with the Platform version and `:canary`, and tags the commit `v0.MINOR.PATCH-canary.N`. Its GitHub release is a pre-release.

N counts up within one target, which is the next patch after the newest plain version unless a candidate already chose a higher one. All of the following run from **Actions → Publish Release**:

| Action | Branch | Inputs |
| --- | --- | --- |
| Cut a candidate now, if something a Home installs changed | `canary` | channel `canary`, nightly |
| Cut a candidate although the trees did not change (for example a third-party digest refresh), on a commit without one | `canary` | channel `canary` |
| Start the next minor target | `canary` | channel `canary`, minor bump |
| Start the next patch target | `canary` | channel `canary`, advance version |
| Promote a candidate | `master` | channel `stable`, candidate `0.1.4-canary.3` |
| Publish a Hotfix Release | `master` | channel `stable`, hotfix |

**Minor bump.** It is explicit: the checkbox, or this line in the message of a commit merged to `canary` since the last Release. In a pull request merged with a merge commit, it goes in the message of the merge commit. It holds while cuts stay on that minor target, so repeating it there changes nothing. Advancing starts a new target, so a minor bump after it selects the next minor.

```text
Bump-Platform-Minor: true
```

**Advance.** Only the newest candidate for a target can be promoted. Advance before newer work lands to keep the current one promotable: cuts then continue on the next target. A commit carries at most one candidate and one Stable Release, so advance from a `canary` commit that has no candidate yet, for example one that changes only documentation. On a commit whose unfinished candidate was not an advance, the run is refused: finish that candidate without the option first. Combined with a minor bump, it starts the next minor target.

**Promote.** Merge the `canary` → `master` PR with a merge commit, then promote. The run is refused unless the candidate exists, its platform trees match `master`, it is the newest candidate for its target, and its plain version is unused and newer than Stable. Nothing is rebuilt: the plain Release has the candidate's digests, stack files, and Updater binaries, and its tag is on the candidate's commit. It moves Stable and `:latest` only. Canary keeps serving the candidate, so Canary Homes are not offered the same build again (ADR-0047).

**Hotfix.** For an urgent fix when Canary is not ready. It builds `master` as the next plain patch, moves Stable only, and opens a sync PR into `canary`. Merge that PR. Opening it needs **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**, which the organization can also disallow. Without it the run still succeeds, with a warning and a link in its summary for opening the PR from the pushed `sync/stable-<version>-to-canary` branch by hand. Candidates for the version it took can no longer be promoted, and the next cut moves past it. Homes running a candidate do not install it. Any other Stable run is refused, so Stable never gets an untested build by accident.

**Retry.** Re-run the workflow run, or start it again with the same inputs on the same commit. It finishes the same version at whatever step was interrupted and never moves a channel backwards. Once Canary serves the candidate, only a re-run is accepted: starting a new Canary run on that commit is refused, because it would be a second candidate, and the nightly run skips it. The next nightly run finishes an interrupted candidate by itself if `canary` is still at its commit. If `canary` has moved on, it cuts a new candidate instead, even if nothing a Home installs changed. If an interrupted advance cannot be told from a normal first cut, its retry is refused too; finish it without advance version. A draft GitHub release is not a Release; the retry replaces it. Re-running an old run that never published is refused once a later Release contains its commit. A refused request leaves every channel and tag unchanged.

Postgres, Mosquitto, and Zigbee2MQTT are pinned by digest. They do not receive `:canary` or `:latest`. Homes install the signed manifest.

Each `v0.*` GitHub release carries its own immutable `release-manifest.json`. The channel manifests are mutable pointers, so they are served from the install host instead: `https://get.nemu.sh/releases/canary.json` and `https://get.nemu.sh/releases/stable.json`. The workflow writes them to the `nemu-release-channels` Vercel Blob store on the `nemu-web` project, with a 60-second cache, so a promotion shows up within a few minutes. The host is not trusted. The installer and Updater verify the signature against the pinned release key, and the Updater refuses a Platform version older than the installed one.

OS releases have their own signed OS manifest per channel, at `https://get.nemu.sh/releases/os/canary.json` and `https://get.nemu.sh/releases/os/stable.json`, in the same Blob store and signed with the same release key (ADR-0054). It names its channel, when it was issued (`issuedAt`, in Unix seconds), the OS version, the update bundle and flashable image for each board, the hash that Rugix checks the bundle with (`slotHash`), the oldest Release that may install it (`minPlatformVersion`), and withdrawn OS versions. On nemuOS the Updater downloads the OS release its channel offers after its hourly check, and writes it to the spare System slot. It restarts into it by itself inside the Update window, 03:00 to 05:00 in the Home timezone unless an Owner sets another, or at once when an Owner asks for it. Core takes that request on a Local link and over the Relay, but no app has a screen for it or for the window yet. It keeps the OS release only if the services that worked before work again, and returns to the previous System slot otherwise. The signature covers the manifest's bytes as served, so it must be published exactly as signed. The Updater refuses a manifest of another channel, and one issued before the newest it accepted from that channel. If the host can't be reached, it uses the newest it accepted. It ignores fields it doesn't know there. A Release manifest with an unknown field is rejected, so nothing about OS releases may go in `releases/<channel>.json`. Until an OS release is published, both paths answer 404, which the Updater reads as no OS release.

`core-v*` and `matter-v*` do not publish a platform Release.

The private release-signing key is the `NEMU_RELEASE_SIGNING_KEY` secret. The Blob write token is the `NEMU_RELEASE_CHANNELS_BLOB_TOKEN` secret. Only the `publish` job reads them, in the environment `release-signing`.

See [`.github/workflows/publish-release.yml`](../../.github/workflows/publish-release.yml).

### First activation

The Publisher change itself is a `platform/` change, so merging it into `canary` publishes `0.1.4-canary.1`. Updaters at 0.1.2 and older treat candidates as not newer and reject a Hotfix Release's manifest. Before merging it:

1. Cut the bridge Release, 0.1.3, under the previous scheme and publish it on Stable. Do not merge `platform/` or `infra/prod/` changes into `canary` between the two.
2. Confirm every Home runs 0.1.3: check the Platform version in each Home's dashboard Settings. There is no telemetry. A Canary Home that missed it can switch to Stable, install 0.1.3, and switch back while Stable serves it. Re-running the installer does not replace an existing Home's Updater.
3. Merge. Do not run **Publish Release** on `master` until the change reaches `master`, because the workflow there still uses the previous scheme.

Security controls: [github-release-protections.md](github-release-protections.md).

## Publishing an OS release (maintainers)

An OS release is one publication of nemuOS (ADR-0054). It ships separately from Releases, and every OS release is an explicit run of **Actions → Publish OS release**. The nightly run never cuts one, because each one restarts every Home on its channel. The image has not run on a Raspberry Pi 5 yet. Publish nothing until the hardware proof (NEM-570) ends in a go. Dry runs are fine.

When to publish one, and how a security fix gets from upstream to Homes: [Security fixes for nemuOS](os-security-fixes.md).

| Action | Branch | Inputs |
| --- | --- | --- |
| Cut an OS release for Canary | `canary` | action `cut`, minimum Platform version |
| Promote an OS release to Stable | `master` | action `promote`, OS version |
| Publish an urgent fix to Stable | `master` | action `urgent`, minimum Platform version |
| Withdraw an OS release | `canary` or `master` | action `withdraw`, OS version |

**Before you cut.** Run the virtual machine test on the commit you are about to publish: **Actions → nemuOS → Run workflow**, on the same branch, and wait for `vm`. It takes over an hour. Skip it only if `vm` already passed on the same `os/`. **Publish OS release** doesn't check that it passed. That run does test first start, local recovery and the trial guard, and checks the image, and publishes nothing if one fails. Pull requests run no nemuOS checks. To run it on your computer, see [the image recipe](../../os/README.md#the-virtual-machine). An urgent fix needs it too.

`get.nemu.sh` is deployed from `master`. Before the first cut, check that `master` has the `/releases/os/` rewrite in [`apps/web/vercel.json`](../../apps/web/vercel.json). Without it, no Controller can read the manifest and the run fails after it publishes.

**Cut.** The run builds and checks the `pi5` image and update bundle from [`os/`](../../os/README.md). It takes the next patch after the newest OS version, starting at `0.1.0`. It creates the GitHub release `os-v0.MINOR.PATCH` with the image, the bundle, the package list and the signed `os-manifest.json`. Then it signs a manifest for Canary, writes it to `releases/os/canary.json`, and waits until `get.nemu.sh` serves it. The minimum Platform version is the oldest Release whose Updater can install this OS release. There is no default. Look it up in the Release that first shipped what the image needs.

**Promote.** Merge the `canary` → `master` PR with a merge commit first. Stable then gets the same OS version, with the same files. Nothing is rebuilt. The run is refused unless Canary has served the version, `os/` on `master` is the tree it was built from, it is newer than every other version that Stable ever offered, and it isn't withdrawn. Stable may skip versions.

**Urgent fix.** For a fix that can't wait for Canary. The run builds `master`, takes the next OS version, and publishes it to Stable only. It opens a sync PR into `canary` that carries the fix. Merge that PR. If Actions may not open pull requests, the run still succeeds and its summary says how to open the PR by hand. Versions that were cut before the urgent fix can no longer be promoted.

**Withdraw.** The run adds the version to `withdrawn` in both channels' manifests and signs them again. A channel that was serving the version goes back to the newest version it served before that isn't withdrawn, and the run's summary says so. If there is none, the channel keeps naming the withdrawn version, and no Home installs it. A Home that already runs the version keeps it until a newer one arrives. An OS version that was withdrawn can't be published again, and once Stable has offered it, no older version can be promoted. Cut a new one. A tag without an `os-manifest.json` stops every other action, but not a withdrawal.

**Retry.** Re-run the interrupted run, or start it again with the same inputs on the same commit. It finishes the same OS version from the step that was interrupted, and never moves a channel backwards: a channel that ever offered a later version stays where it is, also when that version was withdrawn. A commit has one OS version and one minimum Platform version, so another minimum needs a new commit. An old run that never published is refused once a later cut contains its commit. A refused request changes nothing.

Before it plans, a run reads both channels' manifests from the Blob store and compares them with what `get.nemu.sh` serves. It waits up to two minutes for each, because of the cache, then stops and changes nothing. Wait a few minutes and re-run it.

While Canary has no manifest although an OS version was cut for it, only a retry of that cut can finish. Every other run is refused, because the versions that Canary served and the withdrawn ones would be lost. Stable has the same rule for urgent fixes. If the manifest was there before, restore it: download `os-canary.json` or `os-stable.json` from the newest run that wrote that channel, in its artifact `nemu-os-channels-<attempt>`, and write it back with [`publish-channel-manifest.mjs`](../../scripts/channel-publisher/publish-channel-manifest.mjs). The artifacts stay for 90 days.

If the first cut was interrupted and can't be retried, delete its GitHub release and then its `os-v` tag. GitHub never gives out that tag name again, so raise `OsVersion::first` in [`os_manifest.rs`](../../platform/updater/src/os_manifest.rs) to the next patch before you cut again. Do this only if Canary never had a manifest.

**Another release key.** The publisher verifies every earlier manifest with the one pinned release key. Before you change that key, make the publisher accept the earlier key too, or every run is refused.

**Several runs.** Only the `publish` jobs wait for each other, so a withdrawal doesn't wait for a build. If two cuts were prepared at once, the first to publish takes the OS version and the other stops. Start that one again.

**Dry run.** Turn on the dry-run input. The run does everything up to publishing and works on any branch. It has no secret and no permission to write, and it signs with a key made for that run. The summary shows the OS version it would take and the size of each file. The files stay for 14 days as the artifacts `nemu-os-pi5` and `nemu-os-manifests`. Start one on your branch to try a change to the workflow or its scripts. It doesn't show whether the two secrets are set.

The run refuses an image or a bundle of 2 GiB or more, which GitHub doesn't accept as a release file. It also refuses to publish a draft whose files differ from the ones that were built, because a published release can't be corrected.

The `build` in the manifest and in the image is the git tree hash of `os/` at the commit that was cut. The Updater never installs the build that it already runs, or one that failed its health gate, under a new OS version. A new cut of an unchanged recipe therefore reaches no Home that has the earlier one.

A channel's manifest also has `served`, the OS versions the channel has offered. The Updater doesn't read it. The manifest on the GitHub release has the `kind` `os-cut`, belongs to no channel, and has `urgent` for a version that was built for Stable only.

The workflow uses the same two secrets as **Publish Release**. The planner is `publish-os-release` in `platform/updater`. [`scripts/publish-os-release.sh`](../../scripts/publish-os-release.sh) carries out its decision, and [`scripts/os-recipe.sh`](../../scripts/os-recipe.sh) is the one place that knows the recipe's path, commands and file names.

To offer a bundle to one test Controller without publishing it, use [a private test source](os-test-source.md).

## Related

- [Security fixes for nemuOS](os-security-fixes.md)
- [Subdomain cutover](subdomain-cutover.md)
- [GitHub release protections](github-release-protections.md)
- [Architecture overview](../architecture/overview.md)
