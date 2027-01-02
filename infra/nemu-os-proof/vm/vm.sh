#!/usr/bin/env bash
# Runs out/vm/nemu-os-a.img.xz in QEMU inside a container, as a stand-in for the
# Raspberry Pi. Built by `./build.sh --board vm`.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: vm/vm.sh COMMAND

  flash PUBLIC_KEY  make a new 24 GB disk from image A and put the key on it
  on                start the VM; SSH answers on root@127.0.0.1 port 2569
  cut               cut the power: kill QEMU without telling the guest
  log               print the serial console, across restarts
  down              remove the container and the disk
EOF
}

name=nem569-vm
in_vm() { docker exec -i "$name" bash -euo pipefail -c "$1"; }

container() {
  # Also starts one that Docker stopped, after a restart of the host say.
  docker start "$name" >/dev/null 2>&1 && return
  docker build -q -t nem569-qemu vm >/dev/null
  # Its own subnet. The guest's docker0 has the addresses of Docker's default
  # network, so it would send its replies to itself.
  docker network inspect nem569-net >/dev/null 2>&1 ||
    docker network create --subnet 192.168.69.0/24 nem569-net >/dev/null
  docker run -d --init --name "$name" --network nem569-net -p 127.0.0.1:2569:2222 \
    -v nem569-vm:/vm -v "$PWD/out:/out:ro" nem569-qemu >/dev/null
}

case "${1:-}" in
  flash)
    [ -s "${2:-}" ] || { usage >&2; exit 2; }
    container
    in_vm 'pkill -9 qemu-system || true
      rm -f /vm/*
      xz -dc /out/vm/nemu-os-a.img.xz | dd of=/vm/disk.img bs=4M conv=sparse status=none
      truncate -s 24G /vm/disk.img
      cp /usr/share/AAVMF/AAVMF_VARS.fd /vm/vars.fd'
    in_vm 'start=$(sfdisk -J /vm/disk.img | jq ".partitiontable.partitions[0].start")
      cat >/tmp/key; mcopy -o -i "/vm/disk.img@@$((start * 512))" /tmp/key ::nemu-ssh.pub' <"$2"
    ;;
  on)
    container
    # Emulated, not virtualised: Docker on a Mac has no KVM. Same CPU model as
    # the Raspberry Pi 5. cache=unsafe only skips flushes to the host: what the
    # guest has written survives `cut`, what it still holds in memory does not.
    in_vm '! pgrep qemu-system >/dev/null || { echo "already on" >&2; exit 1; }
      getent hosts deb.debian.org >/dev/null || { echo "no DNS" >&2; exit 1; }
      for blocked in any.convex.site any.convex.cloud; do
        ! getent hosts "$blocked" >/dev/null || { echo "the VM could reach $blocked" >&2; exit 1; }
      done
      qemu-system-aarch64 -machine virt -cpu cortex-a76 -smp 4 -m 4096 \
        -accel tcg,thread=multi,tb-size=1024 \
        -drive if=pflash,format=raw,readonly=on,file=/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd \
        -drive if=pflash,format=raw,file=/vm/vars.fd \
        -drive if=none,id=disk,format=raw,file=/vm/disk.img,cache=unsafe \
        -device virtio-blk-pci,drive=disk,bootindex=1 \
        -netdev user,id=net,hostfwd=tcp::2222-:22 -device virtio-net-pci,netdev=net,romfile= \
        -device virtio-rng-pci -display none -monitor none \
        -chardev file,id=serial,path=/vm/serial.log,append=on -serial chardev:serial -daemonize'
    ;;
  cut) in_vm 'pkill -9 qemu-system' ;;
  log) in_vm 'cat /vm/serial.log' ;;
  down)
    docker rm -f "$name" >/dev/null
    docker volume rm nem569-vm >/dev/null
    docker network rm nem569-net >/dev/null
    ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
