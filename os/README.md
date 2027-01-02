# nemuOS

The recipe for the nemuOS image ([ADR-0054](../docs/adr/0054-run-controllers-on-nemu-os-with-two-system-slots.md)):
Debian 13 with two System slots, updated by [Rugix](https://rugix.org) (provisional).
Every input is pinned in [lock.json](lock.json), except the Matter roots, which
[matter-roots.sha256](matter-roots.sha256) pins.

No image from this recipe has run on a Raspberry Pi 5 yet. What is marked
"provisional" here and in the recipe waits for the hardware proof (NEM-570), and the
proof wins.

## Build

```sh
os/build.sh pi5    # or vm, which only CI and tests use
os/check.sh pi5    # checks the files without starting them
```

This needs Docker that allows `--privileged`, `jq`, about 15 GB of free disk, and arm64
Linux or a Mac with Apple silicon. `--os-version` sets the OS version; without it, it is
`0.0.0`. While you change the recipe, `--cache` keeps the finished layers for the next
build, several GB each time, until `docker volume rm nemu-os-bakery`. The files land in
`out/<board>/`:

| File | What it is |
|---|---|
| `nemu-os-<board>.img.xz` | The image, to write to a drive |
| `nemu-os-<board>.rugixb` | The update bundle, for the spare System slot |
| `nemu-os-<board>.rugixb-hash` | What Rugix wants as `--bundle-hash`. It is not the SHA-256 of the file |
| `nemu-os-<board>.packages.tsv` | Every package with its version and licences |
| `release.json` | The OS identity file in the image, `/etc/nemu-os/release.json` |
| `SHA256SUMS` | Checksums of the first four |

`build` in `release.json` is the git tree hash of this directory. For a clean checkout it
is `git rev-parse HEAD:os`.

## Move the lock

A weekly workflow does this and opens a pull request with the package changes and the
security advisories they fix
([Security fixes for nemuOS](../docs/deployment/os-security-fixes.md)). It leaves new
major versions to you.

By hand, edit [lock.json](lock.json), then build and check both boards. Put the difference
between the old and the new package lists in the pull request. `os/build.sh pi5 --packages`
makes only the list, in a minute or two.

| Part | What it means | How to move it |
|---|---|---|
| `debianSnapshot` | Debian main, updates and security as they were at this moment on [snapshot.debian.org](https://snapshot.debian.org). Every package that isn't listed below comes from here, the `vm` kernel too | Any UTC time at least a day ago |
| `bakery` | The Rugix Bakery container that builds the image and the bundle | Tag and digest from `docker buildx imagetools inspect ghcr.io/rugix/rugix-bakery:<tag>` |
| `packages` with group `engine` | Rugix Ctrl, which writes and switches the slots on the Controller | [Rugix releases](https://github.com/rugix/rugix/releases) |
| `packages` with group `docker` | Docker Engine, its CLI, containerd and the Compose plugin (provisional) | `Packages` in [Docker's archive](https://download.docker.com/linux/debian/dists/trixie/stable/binary-arm64/). A new major version of the Engine gets an OS release of its own |
| `packages` with group `pi5` | Raspberry Pi's boot files, kernel, and Wi-Fi and Bluetooth firmware | `Packages` in [Raspberry Pi's archive](https://archive.raspberrypi.com/debian/dists/trixie/main/binary-arm64/). The names of the two `linux-` packages contain the kernel's version, so they change too |

Each package has the `name` and `version` of its Debian control file, the `url` and the
`sha256`. The build stops when one can't be fetched or differs, and names it. The archives
of Raspberry Pi and Docker keep no promise about old versions, so an old lock can stop
building. The build never takes another version instead.

The build fetches the Matter roots from GitHub at the commit in the first line of
[matter-roots.sha256](matter-roots.sha256), and stops when one differs from its hash.
Until the installer goes, `scripts/matter-roots.sha256` must be the same file.

## First start

[nemu-first-start.service](recipes/nemu/files/usr/lib/systemd/system/nemu-first-start.service)
runs [first-start](recipes/nemu/files/usr/lib/nemu-os/first-start) at every start until it
has finished once. It waits for a network, downloads and verifies the channel's Release,
makes the Home's secrets, starts the Home, installs the units of the host daemons, and
announces the Home on the local network. It asks for nothing. It doesn't open the Claim
window: Core does, once it has registered with Nemu. First start needs Ethernet.

It also needs a drive sold as 32 GB or larger. Before it makes, downloads or erases anything,
it compares the drive that the system runs from with `MIN_DRIVE_BYTES`, 28 GiB. On a smaller
one it says so on the screen and stops. systemd doesn't run it again until the next start of
the Controller. A Home that is already there is left alone, and a size that can't be read
stops nothing. 64 GB or more is better, for longer History.

After any other failure it runs again from the top, 30 seconds later. After a power cut it runs
again at the next start. A new run:

- downloads the images again if the power went before they were all on the drive.
- replaces the Release with a newer one on the channel, until Core has answered once. A
  Core that is still starting gets two minutes to answer first.
- erases the Home data and makes it again, until PostgreSQL has made its database. Core
  starts only after that, so nothing here erases a Home that somebody could have claimed.

| What | Where |
|---|---|
| What the image carries for it: the release key, the Matter roots, Zigbee settings and units | [/usr/share/nemu-os/first-start](recipes/nemu/files/usr/share/nemu-os/first-start) |
| How far it is | `/opt/nemu/.first-start/`. With the file `finished` in it, first start never runs again |
| Its line for the screen | `/run/nemu-os/first-start` |
| The Release channel for a new Home | `/run/nemu-os/channel`, written by local recovery when a USB stick asks for one: one word, `stable` or `canary` |

A key that is already in `/opt/nemu/updater/release-public-key` stays, so an OS update
that carries an older key can't undo a change of key.

[nemu-screen.service](recipes/nemu/files/usr/lib/systemd/system/nemu-screen.service)
keeps the Controller's name, its address, one line of state and what local recovery did on
the screen. There is no login prompt. No screen has been connected to a Raspberry Pi 5 to see it.

```sh
os/first-start.test.sh    # in a container, with Docker and systemd replaced, about a minute
```

It cuts the power before every command of first start in turn, and checks that the next
start ends with the same Home.

## Local recovery

[nemu-local-recovery.service](recipes/nemu/files/usr/lib/systemd/system/nemu-local-recovery.service)
runs [local-recovery](recipes/nemu/files/usr/lib/nemu-os/local-recovery) at every start,
before Docker, first start and Nemu's host daemons. It looks for `nemu-setup.json` on a
removable USB drive that isn't the one the system runs from, and does what the file asks for.
[Reset a Controller or open support access with a USB stick](../docs/deployment/usb-stick.md)
describes the file.

Without a stick it gives up after 5 seconds (`WAIT_S`, provisional), and a test holds it under
6. A USB drive that the kernel has seen but that isn't ready gets 20 seconds. Whatever
happens, systemd lets the Home start after a minute.

| What | Where |
|---|---|
| Its lines for the screen | `/run/nemu-os/local-recovery` |
| Support access is on, with the key it accepts | `/run/nemu-os/support-access`. The Updater reports it as `supportAccess` |
| How far a Factory reset is | `nemu-reset` on the boot-selection partition, which a reset keeps |
| Which reset a stick has had | `nemu-reset-done.txt` on the stick |

A Factory reset goes in this order, so that a power cut anywhere leaves either everything as
it was or a reset that finishes at the next start, with or without the stick:

1. It writes the mark to the stick under another name. If that fails, it refuses.
2. It notes `asked ID` in `nemu-reset`. From here the reset will be done.
3. `rugix-ctrl data wipe` leaves a marker on the same partition.
4. It notes `erased ID`, renames the mark on the stick, and restarts the Controller.
5. Rugix formats the data partition before it mounts it, and then removes its marker. If the
   power goes, it does so again.

A start that finds `asked` goes on from step 1. One that finds `erased` with the ID on the
stick says that the reset is done, so this Controller never uses an ID twice in a row, not
even when the stick lost its mark. It doesn't use `rugix-ctrl state reset`, which deletes the files one by
one, its own marker among them, and so could leave half a Home.

When the data partition doesn't mount, Rugix starts the confirmed system without it
instead. Local recovery still runs then, so a stick can repair the Controller.

Support access is [nemu-support-access.service](recipes/nemu/files/usr/lib/systemd/system/nemu-support-access.service),
which nothing but local recovery starts. Debian's own SSH units are masked, and so is the
part of systemd that starts an SSH server whenever one is installed. The image has no host key:
each start of support access makes one.

```sh
os/local-recovery.test.sh    # in a container, with the drives, Rugix and systemd replaced
```

It cuts the power before every command of a Factory reset in turn, with the stick left in and
pulled out. No USB stick has been plugged into a Raspberry Pi 5 to try any of this.

## Trial guard

[nemu-trial-guard.service](recipes/nemu/files/usr/lib/systemd/system/nemu-trial-guard.service)
runs [trial-guard](recipes/nemu/files/usr/lib/nemu-os/trial-guard), which restarts the
Controller when nothing has confirmed a Trial start in time. The boot loader then starts the
previous System slot.

Rugix says whether a start is a trial. When it can't, the guard goes by what Rugix told
[its hook](recipes/nemu/files/etc/rugix/hooks/boot/post-init/10-nemu-requires-commit) just
before systemd started, which is in `/run/nemu-os/requires-commit`. Without `true` there, the
guard leaves the Controller alone. Rugix also says `true` when it can't read the default slot.

```sh
os/trial-guard.test.sh    # in a container, with Rugix, systemd and the clock replaced
```

## Change the image

| Where | What |
|---|---|
| [recipes/nemu/files](recipes/nemu/files) | Nemu's own scripts and units. Every unit in it that has an `[Install]` section is enabled |
| [recipes/system](recipes/system) | Host services, users and settings |
| [state.toml](recipes/system/files/etc/rugix/state.toml) | What survives a restart. Everything else is thrown away |
| [recipes/board](recipes/board) | What differs between the boards. The other half is `target` in [rugix-bakery.toml](rugix-bakery.toml) |
| [layers/common.toml](layers/common.toml) | `bluetoothd`: on (provisional) |
| [nemu-trial-guard.service](recipes/nemu/files/usr/lib/systemd/system/nemu-trial-guard.service) | `GUARD_S`: how long a Trial start may stay unconfirmed, 10 minutes (provisional) |

`/etc/systemd/system` is on the data partition, where the Updater puts the units of
Nemu's host daemons (provisional). Both slots share it, so the build moves the image's
own links to `/usr/lib/systemd/system`.

## The virtual machine

```sh
os/build.sh vm && os/check.sh vm
os/vm/test.sh            # starts out/vm/ and tests it
os/vm/test.sh updates    # tests only this checkout's Updater, after a fresh start
os/vm/test.sh recovery   # tests only what a USB stick does, after a fresh start
os/vm/network-test.sh    # tests this checkout's Controller Wi-Fi with a simulated radio
```

On a Mac with Apple silicon and QEMU (`brew install qemu`), the machine runs at the Mac's own
speed, and `updates` takes about 20 minutes. Anywhere else, CI included, QEMU runs
in a container and emulates every instruction, which needs only Docker and takes hours.
`NEMU_VM_EMULATE=1` does that on a Mac too.

Pull requests run no nemuOS checks, so run the tests above yourself when you change `os/`.
The weekly refresh runs the virtual machine, and so does **Actions → nemuOS**
when you start it by hand. Run it before you cut an OS release.

[vm/vm.sh](vm/vm.sh) starts, stops and cuts the power of the same machine by hand, and
`vm.sh run` runs a script in it as root:

```sh
os/vm/vm.sh new && os/vm/vm.sh on
echo 'systemctl --failed' | os/vm/vm.sh run 300
os/vm/vm.sh down
```

Its Home is the live Stable Release from get.nemu.sh, verified with the real key, so the
test needs the internet and no secret. [vm/convex.py](vm/convex.py) answers in place of
Nemu's Convex and accepts every Controller, so no test registers a Controller with the real
one. The machine's network cable always ends in the container, where
[vm/serve.sh](vm/serve.sh) resolves every name under `convex.site` and `convex.cloud` to the
stand-in. Without the container the machine has no network, and it doesn't start.

[vm/test-source.sh](vm/test-source.sh) builds this checkout's Updater, puts it in the VM as
an Update would, and offers it OS releases that a throwaway key signed. The bundles are
copies of `out/vm/nemu-os-vm.rugixb` with a few files changed, so each takes half a minute
and no second image build. `good` works, and `no-docker` must fail the health check. To do
the same by hand once the Home has started:

```sh
os/vm/test-source.sh build && os/vm/test-source.sh bundle good
os/vm/test-source.sh offer good && os/vm/test-source.sh inject
```

`docker volume rm nemu-os-cargo` removes what it compiled.

`test.sh` proves what is in the image, first start, the slots, the trial guard, and that this
checkout's Updater installs an OS release inside the Update window or on request, starts over
after a power cut, and goes back from an OS release without Docker. What it doesn't prove:

- The machine boots through GRUB, so it says nothing about the Raspberry Pi's firmware,
  kernel, radios, screen or timing. No time measured in it is one for a Raspberry Pi.
- `vm.sh cut` loses what the guest hadn't written to its drive yet. What it had written stays,
  because QEMU's host still holds it. A real drive can also lose what is in its own cache.
- The Home is a Stable Release with a newer Updater. The rest of a Release that isn't on
  Stable yet, and claiming a Home, aren't tested.
