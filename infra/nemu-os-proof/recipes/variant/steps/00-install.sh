#!/bin/bash
set -euo pipefail
boot="${RUGIX_LAYER_DIR}/roots/boot"
units=/usr/lib/systemd/system
if [ -e "$boot/kernel_2712.img" ]; then board=pi5 kernel=kernel_2712.img; else board=vm kernel=vmlinuz; fi

printf '{"osVersion":"%s","board":"%s","variant":"%s","debianSnapshot":"%s"}\n' \
  "$RECIPE_PARAM_VERSION" "$board" "$RECIPE_PARAM_VARIANT" "$(cat /etc/nemu-os/debian-snapshot)" \
  >/etc/nemu-os/release.json

case "$RECIPE_PARAM_VARIANT" in
  a | b) ;;

  # Cut short rather than missing. A boot loader that finds no kernel can
  # notice; half a kernel is the harder case, and the one reported to stop a
  # Raspberry Pi 5 until its power is cycled.
  no-kernel)
    truncate -s "$(($(stat -c %s "$boot/$kernel") / 2))" "$boot/$kernel"
    ;;

  # Rugix Ctrl rewrites root= while it installs a bundle, so the wrong root
  # goes where it does not look. Without rootwait and an initramfs the kernel
  # panics instead of waiting.
  panic)
    root=PARTUUID=00000000-0000-0000-0000-000000000000
    case "$board" in
      pi5)
        echo "console=serial0,115200 console=tty1 panic=60 root=$root" >"$boot/panic.txt"
        echo "cmdline=panic.txt" >>"$boot/config.txt"
        ;;
      vm)
        printf 'linux /vmlinuz console=ttyAMA0 panic=60 root=%s\nboot\n' "$root" >"$boot/grub.cfg"
        ;;
    esac
    ;;

  # Docker, and trial confirm after it, wait for this for ever. Only the trial
  # guard is left.
  hang)
    cat >"$units/nemu-proof-hang.service" <<'UNIT'
[Unit]
Description=Never finishes (Nemu OS proof)
# Not docker.socket: this unit starts after the sockets, so systemd would drop
# one of the two to break the loop, and Docker would fail instead of wait.
Before=docker.service

[Service]
Type=oneshot
ExecStart=/bin/sleep infinity
TimeoutStartSec=infinity
UNIT
    mkdir -p "$units/multi-user.target.wants"
    ln -s ../nemu-proof-hang.service "$units/multi-user.target.wants/"
    ;;

  # Not `systemctl mask`, which writes to /etc/systemd/system. That directory
  # comes from the data partition, so the mask would be hidden.
  no-docker)
    ln -sf /dev/null "$units/docker.service"
    ln -sf /dev/null "$units/docker.socket"
    ;;
  *)
    echo "unknown variant $RECIPE_PARAM_VARIANT" >&2
    exit 1
    ;;
esac
