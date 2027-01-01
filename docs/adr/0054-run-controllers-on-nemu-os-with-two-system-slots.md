# Run Controllers on Nemu OS with two System slots

Status: accepted, not yet implemented. The items under "Provisional until the proof" can still change.

Decided in NEM-561. This amends ADR-0006, ADR-0010, ADR-0012, ADR-0028, ADR-0033, ADR-0043, ADR-0048, ADR-0049 and ADR-0053.

Owners install and look after Ubuntu Server themselves, and Nemu updates only its Release. Kernel fixes wait for a restart that nobody asks for, Docker Engine is never updated, and a bad host update has no way back. Nemu can't test every host setup that counts as supported. So Nemu builds, tests and updates the operating system too. **Nemu OS** is the only way to run Nemu, and Ubuntu is unsupported. There is no transition, because only the maintainer runs Nemu today.

## Decisions

- **Base.** Debian 13 from a pinned snapshot, with Raspberry Pi's own kernel and firmware packages, also pinned.
- **Board.** The Raspberry Pi 5 is the first board. The Compute Module 5 comes later. A virtual machine build exists only for CI.
- **Layout.** The drive holds a small boot-selection partition, two System slots and one data partition. Each System slot has a boot partition and a read-only system partition. The data partition keeps the `/opt/nemu` path, Docker's data, the journal, saved network connections and the host's identity files. Anything written elsewhere is lost at the next Controller restart, unless the image declares it persistent.
- **OS update.** The Updater writes an OS release to the spare System slot and restarts the Controller into it for one Trial start. The Updater confirms the slot only after its health gate passes. Otherwise the next Controller restart returns to the previous slot, and a build that failed the gate or didn't start is never tried again. An OS update never changes anything on the data partition that the previous slot couldn't read, so a new major version of Docker Engine ships in an OS release of its own.
- **Downloading an OS release.** After its hourly check, and only when no Release is waiting, the Updater downloads the OS release its channel offers and writes it to the spare System slot. It holds the host lock for the whole time. If anything interrupts it, it starts over at the next hourly check. The spare slot then waits for the Controller restart. The Updater drops it if the channel withdraws that OS release or offers another one.
- **Trial start.** The Updater notes which services work, stops them cleanly, and restarts into the spare slot. It writes each step to the data partition before it acts, and at every start it reads that step first and starts the services again, on either slot. The health gate passes when everything that worked before has worked again for a full minute. It never needs the internet, and a radio that didn't work before doesn't count. It measures time from the kernel's start, so a clock that jumps can't change it. If the gate fails, the Updater stops the services and restarts, which returns to the previous slot. A Trial start that is cut off before a verdict, for example by a power cut, doesn't count against the build. The OS release waits in its slot for one more try, and a second cut ends it. Until there is a verdict, the host lock counts as held by the OS update, also across the restarts.
- **Engine (provisional).** [Rugix](https://rugix.org) writes and switches the slots. It has a boot flow for the Raspberry Pi's one-time `tryboot` start, keeps declared paths on a data partition, and accepts a bundle by a hash the caller supplies. Only the image recipe and one implementation of the Updater's System-slot trait name it, so RAUC can still replace it.
- **Trial guard.** Rugix drops an unconfirmed slot at the next restart, but nothing in it causes that restart. A unit in the image restarts an unconfirmed Trial start after a fixed time, and the hardware watchdog backs it up. The time is 10 minutes of uptime (provisional). The Updater's health gate ends at 8 minutes of uptime (provisional), so the Updater can still stop the services. A check in `scripts/agent-guardrails.mjs` keeps the two apart.
- **OS releases.** They ship separately from Releases. Each Release channel has its own signed OS manifest, served at `https://get.nemu.sh/releases/os/<channel>.json`. A Home's one Release channel covers both kinds, and an OS update and an Update never run at the same time.
- **Signature.** The existing release-signing key signs the OS manifest. A `kind` field keeps an OS manifest from verifying as a Release manifest, and the manifest on a GitHub release has a `kind` of its own. An OS manifest names its Release channel and when it was issued. The Updater refuses another channel's, and one issued before the newest it accepted from that channel, which it keeps on the data partition. It never compares the time with its own clock. The reader checks the signature over the bytes as served and ignores fields it doesn't know, unlike the Release manifest's reader, so a later field can't strand an older Updater. The manifest carries the bundle's SHA-256, so the bundle has no signature of its own (provisional). It also carries the hash that the engine checks the bundle with while it writes the slot. That is a different hash, and the two are never compared.
- **OS version.** One per build, `0.MINOR.PATCH`, baked into the image. Canary gets it first. Promotion publishes the same bytes under the same OS version on Stable, so Stable may skip numbers.
- **Large files.** The flashable image and the update bundle are assets of a GitHub release on an `os-v*` tag. The manifest holds full URLs, so an OS release can move to another host without a new Updater. Cloudflare R2 is the fallback if a file reaches 2 GiB or GitHub limits downloads.
- **Automatic OS updates.** They are always on. The Owner chooses the Update window, 03:00 to 05:00 in the Home timezone by default. The Updater restarts the Controller by itself only inside the window, only with Trustworthy time, and never during an Update, a Home backup, a Home restore or Commissioning. An Owner can install a waiting OS release at once, but not during Commissioning either.
- **Update window.** It lasts at least 1 hour and may cross midnight. The Updater looks every minute while an OS release waits. It restarts only when at least 30 minutes of the window are left, because a Trial start can take 8 minutes and falling back as long again. Whatever holds it back, such as a Home backup, it tries again until then. After an OS update that failed to start, it waits for the next window. A Trial start that was cut off may have its second try in the same window. Each end of the window is the first moment at which the Home's clock shows that time or later. So when the clocks go forward, a skipped time stands for the moment they jump, and a window that is skipped whole doesn't open that night. When they go back, a repeated time stands for its first occurrence, and a window around the repeated hour is one longer window. The Updater keeps its own copy of the window and the timezone, because it must decide while Core is down. Core holds the Owner's setting in the Home's database and repeats it to the Updater every 30 seconds.
- **First start.** A unit in the image runs a script of its own, cut down from the installer to what first start needs. It makes the secrets, verifies and installs the channel's Release, and starts the Home. The image holds no Updater, Log reader, Archiver, Restarter or service image. They keep arriving through Releases. First start needs Ethernet.
- **Controller Wi-Fi.** Core changes the Controller's network through NetworkManager's D-Bus interface, which the image authorises for Core's user only. NetworkManager restores the previous connection by itself unless the Owner's client reaches the Controller again and confirms in time. Only Owners can change it, and only over a Local link. Saved connections are not part of a Home backup.
- **Local recovery.** At every start, a unit in the image looks for `nemu-setup.json` on a USB stick. The file can ask for the Canary channel at first start, a Factory reset, or support access. Support access is an SSH server that accepts one named public key until the stick is removed and the Controller restarts. No SSH server runs otherwise. The unit needs nothing from a Release, so it works when `/opt/nemu` is broken.

## Provisional until the proof

The hardware proof (NEM-570) is postponed. Nothing below has run on a Raspberry Pi 5. These answers come from virtual machine runs and the recipe in [`infra/nemu-os-proof`](../../infra/nemu-os-proof/README.md). Where the proof disagrees, the proof wins and this ADR changes. No OS release is published before the proof ends in a go.

- **Engine.** Rugix, with no signature embedded in the bundle.
- **Trial guard time.** 10 minutes of uptime. No healthy Trial start has been timed on the board. The proof image's own health check gives up at 5 minutes.
- **Bluetooth.** `bluetoothd` is on. This is an assumption. The Matter adapter drives the Bluetooth adapter directly (ADR-0036), and the two haven't been tested together on the board. It stays one setting that is easy to change.
- **Units that last.** `/etc/systemd/system` is on the data partition, where the installer and the Updater write the host daemons' units. The image's own units and the links that enable them are in `/usr/lib/systemd/system`, so each slot has its own copy.
- **Docker.** The packages pinned in the proof's `pins.env`. `/var/lib/docker` and `/var/lib/containerd` are both on the data partition.
- **Installer changes.** The table in the proof's README lists them.

It is also unproven that Core, in its container, can be authorised to NetworkManager by user.

## Considered options

- **Keep supporting Ubuntu beside Nemu OS.** Rejected. Every Ubuntu version and host setup would stay supported and untested, and no Home needs it.
- **An Arch base.** This was the earlier idea, and Debian 13 replaced it. Debian's packages can be pinned to a dated snapshot.
- **An amd64 or Raspberry Pi 4 image as well.** Not in the first version, which targets one board.
- **One system partition updated in place.** Rejected. A bad update would have no way back, as on Ubuntu today.
- **RAUC as the engine.** Held in reserve. It replaces Rugix if the proof rules Rugix out.
- **Rely on the engine to end a bad trial.** Rejected. A system that starts and then hangs would stay hung until someone cut the power.
- **Ship the operating system inside Releases.** Rejected. An OS update restarts the whole Controller, while a Release can install within the hour without one.
- **A second signing key for OS releases.** Rejected. The release key can already replace the Updater, which runs as root, so a second key adds a second secret whose leak is just as total.
- **Candidates for OS releases, as in ADR-0035.** Rejected. The OS version is inside the bytes, so a promotion under a new version would have to rebuild them.
- **Vercel Blob for the large files.** Rejected. It bills transfer per GB, and a file over 512 MB misses its cache on every request and is billed a second transfer charge.
- **Restart as soon as an OS release is ready.** Rejected. The Home would stop answering at a time nobody chose.
- **Put the host daemons and service images in the image.** Rejected. It would freeze their versions to the OS release.
- **Keep the public `curl … | sudo sh` install.** Rejected. It needs a terminal and a host the Owner looks after.
- **A new host daemon for Controller Wi-Fi.** Rejected while Core can be authorised to NetworkManager directly, because NetworkManager already restores a failed change by itself.
- **Factory reset from the apps.** Not in the first version. Anyone with a stolen signed-in phone could start one from anywhere, while a USB stick proves someone is standing at the Controller.

## Consequences

- Nothing reaches a Controller's operating system until Nemu ships it. Fixes are tested and can be undone, but only if the pinned inputs keep moving and OS releases keep coming.
- While the Controller restarts, nothing on it answers. Clients show "Restarting" from what they last heard.
- The default Update window contains 03:30, when Cloud backups run by default (ADR-0050). The host lock keeps the two apart. An OS update waits for the backup and then restarts in the same window if 30 minutes of it are left. A backup that finds an OS update running is skipped.
- When both System slots are unusable, the Owner writes the image to the drive again and restores a Home backup.
- The Ubuntu installer and the proof recipe stay in the repository until the proof ends in a go, because the proof uses both. NEM-595 deletes them. Until then the installer still runs on Ubuntu, but nothing may be built or kept for Ubuntu's sake.

### Left out of the first version

These are not rejected for good: Secure Boot, first start over Wi-Fi alone, static addresses and DNS settings, a host firewall, restarting or shutting down the Controller from the apps, a tool that reinstalls both System slots and keeps Home data, a switch that turns automatic OS updates off, installing Releases inside the Update window, reporting OS update results to Nemu, a Release that names the oldest OS version it needs, and delta updates.
