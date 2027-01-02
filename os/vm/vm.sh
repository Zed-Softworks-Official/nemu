#!/usr/bin/env bash
# Runs out/vm/ in QEMU: on this machine when its QEMU can use Apple's
# hypervisor, otherwise emulated, inside the container. The container always
# holds the guest's whole network, serve.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: os/vm/vm.sh COMMAND

  new            make a new 32 GB disk from out/vm/nemu-os-vm.img.xz
  on [SECONDS]   start the VM, with another time for the trial guard than the
                 image's
  run [SECONDS]  run the shell script on stdin as root in the VM [60]
  cable in|out   plug the network cable in or pull it out. It is in after
                 "new" and "on"
  stick in [KIND]
                 plug in a USB stick with the nemu-setup.json on stdin, on or
                 off. KIND is fat, read-only, which is a FAT stick that can't
                 be written, or exfat, which has no partitions and no file: the
                 guest has to write it [fat]
  stick out      pull it out
  cut            cut the power: kill QEMU without telling the guest
  tear           destroy the start of the data partition of a VM that is off, as
                 a power cut can while it is formatted
  log            print the serial console, across restarts
  convex         print what the Home asked of the stand-in for Convex
  down           stop the VM and remove the container and the disk

The guest reaches the files of out/vm/ at http://10.0.2.2:8000/. Its Home
installs the live Stable Release, and registers with convex.py instead of
Nemu's Convex.

With NEMU_VM_EMULATE=1, every command uses the container's QEMU even where
this machine has a faster one.
EOF
}

name=nemu-os-vm
in_container() { docker exec -i "$name" bash -euo pipefail -c "$1" - "${@:2}"; }

# beside_qemu SCRIPT [ARGUMENT]: runs it where QEMU runs, in the directory that
# holds the disk and the sockets. Every path is relative to it, because macOS
# limits a socket's path to 104 characters. The Mac's bash and tools are old.
if [ -z "${NEMU_VM_EMULATE:-}" ] && qemu-system-aarch64 -accel help 2>/dev/null | grep -qx hvf; then
  disk=$PWD/out/vm-disk scripts=$PWD/vm
  processor=(-accel hvf -cpu host)
  hub() { docker port "$name" 5555 | head -n 1; }
  beside_qemu() { (cd "$disk" && bash -euo pipefail -c "$running; $1" - "${@:2}"); }
else
  disk=$name scripts=/src
  processor=(-accel "tcg,thread=multi,tb-size=1024" -cpu cortex-a76)
  hub() { echo 127.0.0.1:5555; }
  beside_qemu() { docker exec -i -w /vm "$name" bash -euo pipefail -c "$running; $1" - "${@:2}"; }
fi
# The process ID of this VM and of no other QEMU.
running='running() {
  [ -s qemu.pid ] && ps -ww -o args= -p "$(cat qemu.pid)" | grep -qF -- "-name $VM_NAME " && cat qemu.pid
}'
running="VM_NAME=$name; $running"
cut='if pid=$(running); then kill -9 "$pid"; while running >/dev/null; do sleep 0.1; done; fi'

# The drive with a stick in it, and the arguments that plug it in at a start.
# Its path is absolute, because QEMU leaves the directory once it has started.
stick_drive='stick_drive() {
  echo "if=none,id=stick,format=raw,file=$PWD/stick.img,cache=unsafe$([ ! -e stick.read-only ] || echo ,readonly=on)"
}'
stick_device=usb-storage,id=stick,drive=stick,removable=on
monitor() { beside_qemu 'exec python3 "$@"' "$scripts/monitor.py" "$1"; }

# In the container, which has the tools in both cases.
make_stick() {
  in_container 'cd /vm
    cat >setup.json
    rm -f stick.img stick.read-only
    truncate -s 64M stick.img
    if [ "$1" = exfat ]; then
      mkfs.exfat -q stick.img
    else
      printf "label: dos\n2048,,c\n" | sfdisk -q stick.img
      mkfs.vfat -F 32 --offset 2048 stick.img $((63 * 1024)) >/dev/null
      mcopy -i stick.img@@1M setup.json ::nemu-setup.json
    fi
    [ "$1" != read-only ] || touch stick.read-only' "$1"
}

down() {
  if [ "$disk" = "$name" ]; then
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm -f "$name" >/dev/null
  else
    [ ! -d "$disk" ] || beside_qemu "$cut"
    docker rm -f "$name" >/dev/null 2>&1 || true
    rm -rf "$disk"
  fi
}

case "${1:-}" in
  new)
    down
    [ "$disk" = "$name" ] || mkdir -p "$disk"
    docker build -q -t nemu-os-qemu vm >/dev/null
    docker run -d --init --name "$name" -p 127.0.0.1::5555 -v "$disk:/vm" \
      -v "$PWD/out/vm:/out:ro" -v "$PWD/vm:/src:ro" nemu-os-qemu >/dev/null
    # The image has no way in, so systemd takes the shell's unit from the
    # machine: https://systemd.io/CREDENTIALS.
    in_container 'cd /vm
      xz -dc /out/nemu-os-vm.img.xz | dd of=disk.img bs=4M conv=sparse status=none
      truncate -s 32GB disk.img
      cp /usr/share/AAVMF/AAVMF_CODE.no-secboot.fd code.fd
      cp /usr/share/AAVMF/AAVMF_VARS.fd vars.fd
      timeout 60 bash -c "until [ -e /convex/ready ]; do sleep 0.2; done"
      credential() { printf "io.systemd.credential.binary:%s=%s" "$1" "$(base64 -w0)" >"$2"; }
      credential systemd.extra-unit.nemu-test-shell.service shell.txt </src/test-shell.service
      printf "[Unit]\nWants=nemu-test-shell.service\n" | credential systemd.unit-dropin.sysinit.target start-shell.txt
      sed "s|@CA@|$(base64 -w0 </convex/ca.pem)|; s|@OVERRIDE@|$(base64 -w0 </src/test-override.yml)|" /src/test-first-start.conf |
        credential systemd.unit-dropin.nemu-first-start.service first-start.txt'
    ;;
  on)
    # Nemu's Convex must stay out of reach, so without its stand-in there is no
    # start.
    in_container '[ "$(getent ahosts nemu-os-test.convex.site | cut -d" " -f1 | sort -u)" = 10.0.2.2 ]' ||
      { echo "the container doesn't stand in for Nemu's Convex" >&2; exit 1; }
    stick=()
    if beside_qemu '[ -e stick.img ]'; then
      stick=(-drive "$(beside_qemu "$stick_drive; stick_drive")" -device "$stick_device")
    fi
    guard=()
    [ -z "${2:-}" ] || guard=(-smbios "type=11,value=io.systemd.credential.binary:systemd.unit-dropin.nemu-trial-guard.service=$(
      printf '[Service]\nEnvironment=GUARD_S=%s\n' "$2" | base64 | tr -d '\n')")
    hub=$(hub)
    beside_qemu '! running >/dev/null || { echo "already on" >&2; exit 1; }
      qemu-system-aarch64 "$@"' \
      -name "$name" -machine virt "${processor[@]}" -smp 4 -m 4096 \
      -drive if=pflash,format=raw,readonly=on,file=code.fd \
      -drive if=pflash,format=raw,file=vars.fd \
      -drive if=none,id=disk,format=raw,file=disk.img,cache=unsafe \
      -device virtio-blk-pci,drive=disk,bootindex=1 \
      -netdev "stream,id=net,server=off,addr.type=inet,addr.host=${hub%:*},addr.port=${hub##*:}" \
      -device virtio-net-pci,netdev=net,romfile= \
      -device virtio-rng-pci -device virtio-serial-pci \
      -device qemu-xhci ${stick[@]+"${stick[@]}"} \
      -chardev socket,id=shell,path=shell.sock,server=on,wait=off \
      -device virtserialport,chardev=shell,name=nemu-test \
      -smbios type=11,path=shell.txt -smbios type=11,path=start-shell.txt -smbios type=11,path=first-start.txt \
      ${guard[@]+"${guard[@]}"} \
      -chardev file,id=serial,path=serial.log,append=on -serial chardev:serial \
      -display none -monitor unix:monitor.sock,server=on,wait=off -pidfile qemu.pid -daemonize
    ;;
  run) beside_qemu 'exec python3 "$@"' "$scripts/run.py" "${2:-60}" ;;
  cable)
    case "${2:-}" in in) link=on ;; out) link=off ;; *) usage >&2; exit 2 ;; esac
    monitor "set_link net $link"
    ;;
  stick)
    on() { beside_qemu 'running >/dev/null'; }
    pull() {
      beside_qemu '[ -e stick.img ]' || return 0
      if on; then
        monitor "device_del stick"
        # The guest lets go of it first.
        for _ in {1..50}; do monitor "info block" | grep -q "^stick" || break; sleep 0.2; done
      fi
      beside_qemu 'rm -f stick.img stick.read-only'
    }
    case "${2:-}" in
      in)
        pull
        make_stick "${3:-fat}"
        ! on || { monitor "drive_add 0 $(beside_qemu "$stick_drive; stick_drive")" >/dev/null; monitor "device_add $stick_device"; }
        ;;
      out) pull ;;
      *) usage >&2; exit 2 ;;
    esac
    ;;
  cut) beside_qemu "$cut" ;;
  tear)
    beside_qemu '! running >/dev/null'
    in_container 'start=$(sfdisk -J /vm/disk.img | jq ".partitiontable.partitions[5].start")
      dd if=/dev/zero of=/vm/disk.img bs=512 seek="$start" count=16384 conv=notrunc status=none'
    ;;
  log) beside_qemu 'cat serial.log' ;;
  convex) in_container 'cat /convex/calls.log' ;;
  down) down ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
