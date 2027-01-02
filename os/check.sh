#!/usr/bin/env bash
# Checks the files of build.sh without starting them: os/check.sh BOARD
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != --inside ]; then
  case "${1:-}" in pi5 | vm) ;; *) echo "Usage: os/check.sh pi5|vm" >&2; exit 2 ;; esac
  exec docker run --rm -v "$PWD:/project:ro" -w /project --entrypoint ./check.sh \
    "$(jq -r .bakery lock.json)" --inside "$1"
fi

board=$2 project=$PWD out=$PWD/out/$2 name=nemu-os-$2 lock=$PWD/lock.json
failed=0
check() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then echo "ok    $what"; else echo "FAIL  $what"; failed=1; fi
}
not() { ! "$@"; }
cd "$(mktemp -d)"

# The boot partition is FAT on one board and ext4 on the other.
case "$board" in
  pi5)
    layout='524288:c 262144:c 262144:c 83' kernel=kernel_2712.img cmdline=cmdline.txt
    from_boot() { mcopy -n -i boot.img "::$1" -; }
    ;;
  vm)
    linux=0FC63DAF-8483-4772-8E79-3D69D8477DE4
    layout="524288:C12A7328-F81F-11D2-BA4B-00A0C93EC93B 524288:$linux 524288:$linux $linux"
    kernel=vmlinuz cmdline=grub.cfg
    from_boot() { debugfs -R "cat /$1" boot.img; }
    ;;
esac
units=/usr/lib/systemd/system
carried=/usr/share/nemu-os/first-start
# debugfs can fail after printing the whole file.
from_system() { debugfs -R "cat $1" system.img 2>/dev/null || true; }
in_system() { debugfs -R "stat $1" system.img 2>&1 | grep -q '^Inode:'; }
links_to() { debugfs -R "stat $1" system.img 2>&1 | grep -qF "Fast link dest: \"$2\""; }
masked() { links_to "$units/$1" /dev/null; }
can_run() { debugfs -R "stat $1" system.img 2>&1 | grep -qE 'Type: regular +Mode: +0755 '; }
list() { debugfs -R "ls -p $1" system.img 2>/dev/null | cut -s -d/ -f6 | grep -vxE '\.{1,2}'; }
names() { list "$1" | grep -xE "$2"; }
empty() { [ -z "$(list "$1")" ]; }
# holds FILE LINE: the system partition's file has a line that matches.
holds() { from_system "$1" | grep -xE "$2"; }
# As a module or built in.
kernel_has() {
  local modules
  modules=/usr/lib/modules/$(list /usr/lib/modules | head -n 1)
  { from_system "$modules/modules.dep" | cut -d: -f1; from_system "$modules/modules.builtin"; } | grep -E "/$1\.ko(\.xz)?$"
}
# same PARTITION PAYLOAD: the image's partition starts with the bundle's.
same() { cmp -n "$(stat -c %s "$2")" --ignore-initial="$(jq ".[$1 - 1].start * 512" partitions)":0 disk.img "$2"; }
matter_roots() {
  debugfs -R "rdump $carried/matter ." system.img 2>/dev/null
  sed -nE 's#^([0-9a-f]{64}  )(paa|cd)/#\1matter/\2-roots/#p' "$project/matter-roots.sha256" >roots
  sha256sum --check --quiet roots && [ "$(find matter -type f | wc -l)" -eq "$(wc -l <roots)" ]
}
locked_versions() {
  jq -r --arg board "$board" '.packages[] | select(.group | IN("engine", "docker", $board)) | "\(.name)\t\(.version)\t"' "$lock" |
    while IFS= read -r line; do grep -F "$line" "$out/$name.packages.tsv" || return 1; done
}

xz -dc "$out/$name.img.xz" >disk.img
sfdisk -J disk.img | jq .partitiontable.partitions >partitions
rugix-bundler unpack "$out/$name.rugixb" unpacked 2>/dev/null
mv unpacked/payloads/partition-2.img boot.img
mv unpacked/payloads/partition-[45].img system.img

check "the checksums match" sh -c "cd '$out' && sha256sum --check SHA256SUMS"
check "the bundle has the hash beside it" test "$(rugix-bundler hash "$out/$name.rugixb" 2>/dev/null)" = "$(cat "$out/$name.rugixb-hash")"
# The first start adds the second system partition and the data partition.
check "the partitions are the layout's" test "$layout" = \
  "$(jq -r 'map(select(.type != "f" and .type != "5")) | (.[:-1][] | "\(.size):\(.type)"), .[-1].type' partitions | paste -sd' ')"
check "image and bundle hold the same boot partition" same 2 boot.img
check "image and bundle hold the same system" same "$(jq length partitions)" system.img

check "the OS identity file is the build's" cmp "$out/release.json" <(from_system /etc/nemu-os/release.json)
check "the package list is the image's" cmp "$out/$name.packages.tsv" <(from_system /usr/share/nemu-os/packages.tsv)
check "every package has a name, a version and a licence" awk -F'\t' 'NF != 3 || $1 == "" || $2 == "" || $3 == "" { exit 1 }' "$out/$name.packages.tsv"
check "the locked packages have their locked versions" locked_versions

check "the boot partition has a kernel" test "$(from_boot "$kernel" 2>/dev/null | wc -c)" -gt 5000000
check "a kernel panic restarts the Controller" grep -E 'panic=[1-9]' <(from_boot "$cmdline" 2>/dev/null)
check "systemd feeds the hardware watchdog" holds /usr/lib/systemd/system.conf.d/nemu-os.conf 'RuntimeWatchdogSec=[1-9].*'
check "the trial guard starts early" in_system $units/sysinit.target.wants/nemu-trial-guard.service
check "the trial guard waits 10 minutes" holds $units/nemu-trial-guard.service Environment=GUARD_S=600
check "Rugix can run the trial guard's hook" can_run /etc/rugix/hooks/boot/post-init/10-nemu-requires-commit
check "the image carries no machine ID for D-Bus" links_to /var/lib/dbus/machine-id /etc/machine-id
for unit in getty@.service serial-getty@.service console-getty.service; do check "$unit is masked" masked $unit; done
for unit in ssh.service ssh.socket; do check "$unit is masked" masked $unit; done
check "systemd starts no SSH server by itself" links_to /etc/systemd/system-generators/systemd-ssh-generator /dev/null
check "the image has no SSH host key" not names /etc/ssh 'ssh_host_.*'
check "only local recovery can start support access" not holds $units/nemu-support-access.service '\[Install\]'
check "support access accepts nothing but a key" holds /usr/share/nemu-os/support-access/sshd_config 'AuthenticationMethods publickey'
check "local recovery is the recipe's" cmp "$project"/recipes/nemu/files/usr/lib/nemu-os/local-recovery <(from_system /usr/lib/nemu-os/local-recovery)
for module in usb-storage uas sd_mod vfat exfat; do check "the kernel has $module, for USB sticks" kernel_has $module; done
check "root has no password" holds /etc/shadow 'root:[*!]+:.*'
for unit in nemu-local-recovery nemu-first-start nemu-screen; do
  check "$unit is enabled" in_system $units/multi-user.target.wants/$unit.service
done
check "first start is the recipe's" cmp "$project"/recipes/nemu/files/usr/lib/nemu-os/first-start <(from_system /usr/lib/nemu-os/first-start)
check "the release key is the recipe's" cmp "$project"/recipes/nemu/files$carried/release-public-key <(from_system $carried/release-public-key)
check "the Matter roots are the listed ones" matter_roots
check "nothing is in /opt/nemu" empty /opt/nemu
check "nothing is in /etc/systemd/system" empty /etc/systemd/system
if [ "$board" = pi5 ]; then
  check "the firmware starts the watchdog" grep -E '^kernel_watchdog_timeout=[1-9]' <(from_boot config.txt)
  check "the kernel is whole" gzip -t <(from_boot "$kernel")
  dd if=disk.img of=config.img bs=512 count=524288 status=none \
    skip="$(jq '.[0].start' partitions)"
  { mdir -b -/ -i boot.img ::; mdir -b -/ -i config.img ::; cat "$out/$name.packages.tsv"; } >everything
  check "nothing updates the bootloader EEPROM" not grep -iE 'eeprom|pieeprom|recovery\.bin' everything
fi
exit $failed
