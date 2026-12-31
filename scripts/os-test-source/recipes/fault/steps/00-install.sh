#!/bin/bash
# The `no-docker` and `panic` bundles of infra/nemu-os-proof, for the pi5 only.
set -euo pipefail
boot="$RUGIX_LAYER_DIR/roots/boot"
units=/usr/lib/systemd/system

case "$RECIPE_PARAM_FAULT" in
  # Not `systemctl mask`, which writes to /etc/systemd/system. That directory
  # comes from the data partition, so the mask would be hidden.
  no-docker)
    ln -sf /dev/null "$units/docker.service"
    ln -sf /dev/null "$units/docker.socket"
    ;;
  # Rugix Ctrl rewrites root= while it installs a bundle, so the wrong root goes
  # where it does not look. Without rootwait the kernel panics and restarts.
  no-start)
    echo "console=serial0,115200 console=tty1 panic=60 root=PARTUUID=00000000-0000-0000-0000-000000000000" \
      >"$boot/panic.txt"
    echo "cmdline=panic.txt" >>"$boot/config.txt"
    ;;
  *)
    echo "unknown fault $RECIPE_PARAM_FAULT" >&2
    exit 1
    ;;
esac
