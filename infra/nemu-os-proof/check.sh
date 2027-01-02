#!/usr/bin/env bash
# Checks the artefacts of build.sh without a board: ./check.sh [pi5|vm]
# Reads the files only, in the Bakery container, which has the tools.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != --inside ]; then
  # shellcheck source=infra/nemu-os-proof/pins.env
  . ./pins.env
  board=${1:-pi5}
  [ -d "out/$board" ] || { echo "out/$board is missing; run ./build.sh first" >&2; exit 1; }
  exec docker run --rm --name "nem569-check-$$" -v "$PWD:/project:ro" -w /project \
    --entrypoint ./check.sh "$RUGIX_BAKERY_IMAGE" --inside "$board"
fi

board=${2%%-*} out=$PWD/out/$2
failed=0
ok() { echo "ok    $*"; }
bad() { echo "FAIL  $*"; failed=1; }
# check DESCRIPTION COMMAND...
check() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi
}
not() { ! "$@"; }
work=$(mktemp -d)
cd "$work"

# What differs between the boards. The boot slot is FAT on one, ext4 on the other.
case "$board" in
  pi5)
    kernel=kernel_2712.img boot_a=2 boot_b=3 system_a=5
    layout='1:524288:c 2:262144:c 3:262144:c 5:-:83'
    from_boot() { mcopy -n -i "$1" "::$2" - 2>/dev/null || true; }
    # Raspberry Pi's kernel is one gzip file, with a checksum at its end.
    whole_kernel() { gzip -t <"$1"; }
    ;;
  vm)
    kernel=vmlinuz boot_a=2 boot_b=3 system_a=4
    layout='1:524288:C12A7328-F81F-11D2-BA4B-00A0C93EC93B 2:524288:0FC63DAF-8483-4772-8E79-3D69D8477DE4 3:524288:0FC63DAF-8483-4772-8E79-3D69D8477DE4 4:-:0FC63DAF-8483-4772-8E79-3D69D8477DE4'
    from_boot() { debugfs -R "cat /$2" "$1" 2>/dev/null || true; }
    whole_kernel() { [ -s "$1" ]; }
    ;;
esac
from_system() { debugfs -R "cat $1" system.img 2>/dev/null || true; }
in_system() { debugfs -R "stat $1" system.img 2>&1 | grep -q '^Inode:'; }
link_target() { debugfs -R "stat $1" system.img 2>&1 | sed -n 's/^Fast link dest: "\(.*\)"$/\1/p'; }
enabled() { in_system "/usr/lib/systemd/system/$2.wants/$1"; }

# check_system VARIANT: boot.img and system.img are that variant's two slots.
check_system() {
  local variant=$1 release units=/usr/lib/systemd/system
  release=$(from_system /etc/nemu-os/release.json)
  echo "      $release"
  check "is variant $variant" jq -e --arg v "$variant" --arg b "$board" '.variant == $v and .board == $b' <<<"$release"

  from_boot boot.img "$kernel" >kernel
  echo "      $kernel: $(stat -c %s kernel) bytes"
  if [ "$variant" = a ]; then
    check "boot slot holds a whole kernel" whole_kernel kernel
    cp kernel kernel-a
  elif [ "$variant" = no-kernel ]; then
    check "kernel is image A's" cmp -n "$(stat -c %s kernel)" kernel kernel-a
    check "but cut in half" test "$(stat -c %s kernel)" = "$(($(stat -c %s kernel-a) / 2))"
  else
    check "boot slot holds the same kernel as image A" cmp kernel kernel-a
  fi

  check "Docker Engine is there" in_system /usr/bin/dockerd
  check "Compose plugin is there" in_system /usr/libexec/docker/cli-plugins/docker-compose
  check "Rugix Ctrl is there" in_system /usr/bin/rugix-ctrl
  check "trial guard starts early" enabled nemu-trial-guard.service sysinit.target
  check "trial confirm starts" enabled nemu-trial-confirm.service multi-user.target
  check "first start starts" enabled nemu-first-start.service multi-user.target
  check "hardware watchdog is on" grep -q '^RuntimeWatchdogSec=' <(from_system /usr/lib/systemd/system.conf.d/nemu-os.conf)

  if [ "$variant" = hang ]; then
    check "the unit that hangs starts before Docker" enabled nemu-proof-hang.service multi-user.target
  else
    check "no unit hangs" test -z "$(link_target $units/multi-user.target.wants/nemu-proof-hang.service)"
  fi
  if [ "$variant" = no-docker ]; then
    check "Docker is masked" test "$(link_target $units/docker.service)" = /dev/null
  else
    check "Docker is not masked" test -z "$(link_target $units/docker.service)"
  fi
  case "$board:$variant" in
    pi5:panic)
      check "config.txt points to panic.txt" grep -qx 'cmdline=panic.txt' <(from_boot boot.img config.txt)
      check "panic.txt has the wrong root" grep -q 'panic=60 root=PARTUUID=00000000-' <(from_boot boot.img panic.txt)
      ;;
    vm:panic)
      check "grub.cfg has the wrong root" grep -q 'panic=60 root=PARTUUID=00000000-' <(from_boot boot.img grub.cfg)
      ;;
    pi5:*) check "config.txt uses cmdline.txt" not grep -q '^cmdline=' <(from_boot boot.img config.txt) ;;
  esac
}

echo "== nemu-os-a.img.xz"
xz -dc "$out/nemu-os-a.img.xz" >disk.img
table=$(sfdisk -J disk.img)
partition() { jq -r --arg n "disk.img$1" ".partitiontable.partitions[] | select(.node == \$n) | .$2" <<<"$table"; }
for entry in $layout; do
  IFS=: read -r number size type <<<"$entry"
  got="$(partition "$number" size) $(partition "$number" type)"
  if [ "$size" = - ]; then size=$(partition "$number" size); fi
  check "partition $number: ${got:-missing}" test "$got" = "$size $type"
done
slot() { dd if=disk.img of="$2" bs=1M iflag=skip_bytes,count_bytes status=none \
  skip="$(($(partition "$1" start) * 512))" count="$(($(partition "$1" size) * 512))"; }
slot "$boot_a" boot.img
slot "$system_a" system.img
check_system a
if [ "$board" = pi5 ]; then
  echo "      cmdline.txt: $(from_boot boot.img cmdline.txt)"
  check "a kernel panic restarts the Raspberry Pi" grep -q 'panic=[1-9]' <(from_boot boot.img cmdline.txt)
  # An initramfs would not find the root partition, see config.txt.
  check "no initramfs is used" not grep -q '^auto_initramfs' <(from_boot boot.img config.txt)
  check "config.txt starts the watchdog" grep -q '^kernel_watchdog_timeout=[1-9]' <(from_boot boot.img config.txt)
fi
slot "$boot_b" boot-b.img
from_boot boot-b.img "$kernel" >kernel-b || true
echo "      second boot slot: $(stat -c %s kernel-b) bytes of kernel; the first bundle fills it"

for variant in b no-kernel panic hang no-docker; do
  bundle="$out/nemu-os-$variant.rugixb"
  echo "== $(basename "$bundle")"
  rm -rf unpacked
  [ -s "$bundle" ] || { bad "is missing"; continue; }
  # Unpacking checks every block against the hashes in the bundle's header.
  check "hash is the one beside it" test "$(rugix-bundler hash "$bundle" 2>/dev/null)" = "$(cat "$bundle-hash")"
  if ! rugix-bundler unpack "$bundle" unpacked >/dev/null 2>&1; then
    bad "unpacks"
    continue
  fi
  mv "unpacked/payloads/partition-$boot_a.img" boot.img
  mv "unpacked/payloads/partition-$system_a.img" system.img
  check_system "$variant"
done

echo "== SHA-256"
(cd "$out" && sha256sum --check SHA256SUMS) || failed=1
cat "$out/SHA256SUMS"
exit $failed
