# Nemu OS proof

Throwaway images that show whether a Raspberry Pi 5 can carry Nemu OS: Debian 13
with two System slots, updated and rolled back by [Rugix](https://rugix.org).
NEM-569 built this. A person runs it on a board in NEM-570. Nothing here is
signed, published or part of a Release.

## Build

```sh
./build.sh    # image A and five bundles, into out/pi5/
./check.sh    # checks them without a board
```

This needs Docker that allows `--privileged`, about 25 GB of free disk, and arm64 Linux
or a Mac with Apple silicon. The `Nemu OS proof` workflow does the same for every PR
that changes the proof, and keeps the files for 30 days as the artifact
`nemu-os-proof-pi5`.

| File in `out/pi5/` | What it is |
|---|---|
| `nemu-os-a.img.xz` | Image A, to flash |
| `nemu-os-b.rugixb` | A good update: image A with another version |
| `nemu-os-no-kernel.rugixb` | The kernel file is cut in half |
| `nemu-os-panic.rugixb` | The kernel panics: its `root=` names no partition |
| `nemu-os-hang.rugixb` | A unit that Docker waits for never finishes |
| `nemu-os-no-docker.rugixb` | Docker is masked |
| `report.md`, `SHA256SUMS` | Build times, sizes and checksums |

Every pinned input is in [pins.env](pins.env): the Debian snapshot, the Rugix tools,
Raspberry Pi's kernel and firmware, and Docker. To build from another day of Debian:

```sh
./build.sh --snapshot 20261222T000000Z    # into out/pi5-20261222T000000Z/
```

## Flash

Use a card or SSD of 32 GB or more. The first start grows image A to two system slots
of 4 GiB and gives the rest to data.

1. Write `nemu-os-a.img.xz` with Raspberry Pi Imager ("Use custom", no
   customisation), or `xz -dc nemu-os-a.img.xz | sudo dd of=/dev/DISK bs=4M`.
2. A Mac opens two volumes. Put your public SSH key on the first partition, the
   one with `autoboot.txt` in it, as `nemu-ssh.pub`:
   `cp ~/.ssh/id_ed25519.pub "/Volumes/NAME/nemu-ssh.pub"`. On the other volume
   it is ignored.
3. Connect Ethernet and the Zigbee stick, then power. The first start installs the
   current Canary by itself. The claim code is in `journalctl -u nemu-first-start`.

`ssh root@nemu.local` works with that key. There is no password.

## Run

`./proof.sh --help` describes every command and option.

```sh
./proof.sh status                                      # slot, version, trial state
./proof.sh install out/pi5/nemu-os-b.rugixb            # install and restart
./proof.sh repeat out/pi5/nemu-os-panic.rugixb 10      # the same ten times
./proof.sh cut write out/pi5/nemu-os-b.rugixb          # says when to cut the power
./proof.sh cut trial out/pi5/nemu-os-b.rugixb
./proof.sh cut confirm out/pi5/nemu-os-b.rugixb
./proof.sh bluetoothd off                              # or on; lasts across restarts
./proof.sh collect                                     # evidence and a summary
```

Every install and cut adds a line to `results/runs.tsv` with the slot before and
after. `collect` saves the rest to `results/<time>/`. The journal it saves can hold the
claim code, so read it before you share it.

### When a run fails

- `WRONG SLOT`: the Controller answers, but from the slot it should not be in.
- `NOT BY THE GUARD`: the `hang` bundle fell back, but the trial guard didn't do it.
- `CUT TOO LATE`: the write, trial or confirm was over before the cut. It doesn't
  count; run it again.
- `NOT WRITTEN`: the bundle failed to install, or a write ended before the cut.
- `NO ANSWER`: nothing answered within `--timeout`. Look at the screen, write down
  whether it needed its power cycled, and count that as a failure.
- After a new flash, ssh refuses the new host key: delete `results/known_hosts`.

A bundle whose kernel doesn't start leaves no trace on the Controller, so `ok` for
`no-kernel` and `panic` says only that the old slot came back. Watch the screen or the
serial console during the first run of each.

## How a trial start works

An update goes to the slot that isn't running. The next start is a trial: the boot
loader starts the new slot once, and the old one on every start after that unless the
trial is confirmed. Four things end a trial that goes wrong.

| Failure | What restarts the Controller | After |
|---|---|---|
| Kernel panics | `panic=60`, or the watchdog if it is sooner | Up to 60 s |
| Kernel or systemd stops | Hardware watchdog, started by the firmware | 60 s, then 15 s |
| Docker or Core isn't healthy | `nemu-trial-confirm` | 5 min of uptime |
| A unit hangs before Docker | `nemu-trial-guard`, which waits for no other unit | 10 min of uptime |

The boot loader in the Raspberry Pi's EEPROM starts the watchdog, so an old one may not.
Update it before the proof. `collect` saves its version.

`/run/rugix/state/nemu-proof/events.log` has a line for every start, confirm and forced
restart. `cut confirm` makes the trial confirm repeat the real confirm for a minute,
since a single one is over too soon to cut by hand.

## What the installer needs changed

First start runs [scripts/install.sh](../../scripts/install.sh) with
[installer.patch](installer.patch). The build fails if the patch no longer applies.

| Line | Change | Why |
|---|---|---|
| `detect_ubuntu` | Also accepts `ID=debian` | It refuses every other system |
| `check_matter_prereqs` | Leaves BlueZ alone when it is installed | It would start `bluetoothd` again after someone turned it off |
| `write_files` | Writes `.env` whole, then moves it into place | After a power cut it would keep a half-written one |
| `print_claim` | Returns when there is no terminal | It would wait 30 minutes for the claim |

The image also has what the installer would otherwise add or expect: Docker, `jq`,
OpenSSL, Avahi and `python3`, which Ubuntu Server ships and Debian doesn't. First start
sets `NEMU_CHANNEL=canary`, and passes `--force` so that it can run again after a power
cut.

## How the installed units last

The root file system is thrown away at every restart. What must survive is listed in
[state.toml](recipes/system/files/etc/rugix/state.toml) and lives on the data partition,
which both slots share.

- The installer and the Updater write units to `/etc/systemd/system`, so that whole
  directory is on the data partition. Neither needed a change.
- That would also freeze the image's own enabled units at the first version. The build
  moves those links to `/usr/lib/systemd/system`, which each slot has its own copy of.
- A unit in `/etc` therefore wins over the image's. That's why the `no-docker` bundle
  masks Docker in `/usr/lib`.
- Docker 29 keeps images in `/var/lib/containerd`, so that is kept beside
  `/var/lib/docker`.

## The VM

`./build.sh --board vm` builds the same system for a generic UEFI machine. Only
[recipes/board](recipes/board) and the `target` in [rugix-bakery.toml](rugix-bakery.toml)
differ. [vm/vm.sh](vm/vm.sh) runs it in QEMU inside a container:

```sh
vm/vm.sh flash ~/.ssh/id_ed25519.pub
vm/vm.sh on
./proof.sh --host root@127.0.0.1 --port 2569 --cut-with 'vm/vm.sh cut; vm/vm.sh on' \
  cut write out/vm/nemu-os-b.rugixb
```

Its Home points at addresses that don't exist, and the container refuses to look up
Convex names, so the Home registers nowhere and can't be claimed. The second part
matters: a Home on Canary also registers with the Canary Convex, at an address it
takes from the installed Release. Don't run the VM image any other way. The VM boots through GRUB, so it says nothing about the Raspberry Pi's
firmware, its kernel on real hardware, Zigbee, Bluetooth, timing, or what a
power cut does to an SD card.
