# Nemu OS

The recipe for the Nemu OS image ([ADR-0054](../docs/adr/0054-run-controllers-on-nemu-os-with-two-system-slots.md)):
Debian 13 with two System slots, updated by [Rugix](https://rugix.org) (provisional).
Every input is pinned in [lock.json](lock.json).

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
([Security fixes for Nemu OS](../docs/deployment/os-security-fixes.md)). It leaves new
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

## Change the image

| Where | What |
|---|---|
| [recipes/nemu/files](recipes/nemu/files) | Nemu's own scripts and units. Every unit in it is enabled. First start (NEM-577) and local recovery (NEM-589) go here |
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
os/vm/test.sh    # what CI runs: starts out/vm/ and tests it
```

[vm/vm.sh](vm/vm.sh) starts, stops and cuts the power of the same machine by hand, and
`vm.sh run` runs a script in it as root:

```sh
os/vm/vm.sh new && os/vm/vm.sh on
echo 'systemctl --failed' | os/vm/vm.sh run 300
os/vm/vm.sh down
```

It boots through GRUB and emulates every instruction. It proves what is in the image, the
slots and the trial guard, and nothing about the Raspberry Pi's firmware, kernel, radios
or timing.
