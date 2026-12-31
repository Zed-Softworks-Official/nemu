#!/usr/bin/env bash
# Runs out/vm/ in QEMU inside a container.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: os/vm/vm.sh COMMAND

  new            make a new 24 GB disk from out/vm/nemu-os-vm.img.xz
  on [SECONDS]   start the VM, with another time for the trial guard than the
                 image's
  run [SECONDS]  run the shell script on stdin as root in the VM [60]
  cable in|out   plug the network cable in or pull it out. It is in after
                 "new" and "on"
  cut            cut the power: kill QEMU without telling the guest
  log            print the serial console, across restarts
  convex         print what the Home asked of the stand-in for Convex
  down           remove the container and the disk

The guest reaches the files of out/vm/ at http://10.0.2.2:8000/. Its Home
installs the live Stable Release, and registers with convex.py instead of
Nemu's Convex.
EOF
}

name=nemu-os-vm
in_vm() { docker exec -i "$name" bash -euo pipefail -c "$1" - "${@:2}"; }

case "${1:-}" in
  new)
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker build -q -t nemu-os-qemu vm >/dev/null
    docker run -d --init --name "$name" -v "$name:/vm" \
      -v "$PWD/out/vm:/out:ro" -v "$PWD/vm:/src:ro" nemu-os-qemu >/dev/null
    in_vm 'rm -f /vm/*
      xz -dc /out/nemu-os-vm.img.xz | dd of=/vm/disk.img bs=4M conv=sparse status=none
      truncate -s 24G /vm/disk.img
      cp /usr/share/AAVMF/AAVMF_VARS.fd /vm/vars.fd'
    ;;
  on)
    # The image has no way in, so systemd takes the shell's unit from the
    # machine: https://systemd.io/CREDENTIALS. Emulated, since Docker on a Mac
    # has no KVM.
    in_vm '! pgrep qemu-system >/dev/null || { echo "already on" >&2; exit 1; }
      credential() { echo "type=11,value=io.systemd.credential.binary:$1=$(base64 -w0)"; }
      qemu-system-aarch64 -machine virt -cpu cortex-a76 -smp 4 -m 4096 \
        -accel tcg,thread=multi,tb-size=1024 \
        -drive if=pflash,format=raw,readonly=on,file=/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd \
        -drive if=pflash,format=raw,file=/vm/vars.fd \
        -drive if=none,id=disk,format=raw,file=/vm/disk.img,cache=unsafe \
        -device virtio-blk-pci,drive=disk,bootindex=1 \
        -netdev user,id=net -device virtio-net-pci,netdev=net,romfile= \
        -device virtio-rng-pci -device virtio-serial-pci \
        -chardev socket,id=shell,path=/vm/shell.sock,server=on,wait=off \
        -device virtserialport,chardev=shell,name=nemu-test \
        -smbios "$(credential systemd.extra-unit.nemu-test-shell.service </src/test-shell.service)" \
        -smbios "$(printf "[Unit]\nWants=nemu-test-shell.service\n" | credential systemd.unit-dropin.sysinit.target)" \
        -smbios "$(sed "s|@CA@|$(base64 -w0 </convex/ca.pem)|; s|@OVERRIDE@|$(base64 -w0 </src/test-override.yml)|" /src/test-first-start.conf |
          credential systemd.unit-dropin.nemu-first-start.service)" \
        ${1:+-smbios "$(printf "[Service]\nEnvironment=GUARD_S=$1\n" | credential systemd.unit-dropin.nemu-trial-guard.service)"} \
        -chardev file,id=serial,path=/vm/serial.log,append=on -serial chardev:serial \
        -display none -monitor tcp:127.0.0.1:4444,server=on,wait=off -daemonize' ${2:+"$2"}
    ;;
  run) docker exec -i "$name" python3 /src/run.py "${2:-60}" ;;
  cable)
    case "${2:-}" in in) link=on ;; out) link=off ;; *) usage >&2; exit 2 ;; esac
    # Read up to the prompt after the command, or QEMU may never run it.
    in_vm 'exec 3<>/dev/tcp/127.0.0.1/4444
      echo "set_link net $1" >&3
      read -r -t 10 -d ")" <&3 && read -r -t 10 -d ")" <&3' "$link"
    ;;
  cut) in_vm 'pkill -9 qemu-system; while pgrep qemu-system >/dev/null; do sleep 0.1; done' ;;
  log) in_vm 'cat /vm/serial.log' ;;
  convex) in_vm 'cat /convex/calls.log' ;;
  down)
    docker rm -f "$name" >/dev/null
    docker volume rm "$name" >/dev/null
    ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
