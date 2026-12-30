#!/bin/bash
set -euo pipefail
boot="${RUGIX_LAYER_DIR}/roots/boot"
mkdir -p "$boot"

apt-get update -q
case "${RECIPE_PARAM_BOARD}" in
  pi5)
    # raspi-firmware's hooks copy the kernel and the device trees to
    # /boot/firmware. The initramfs goes unused, see config.txt.
    mkdir -p /boot/firmware
    apt-get install -y -q /var/cache/nemu-debs/*.deb
    rm -rf /var/cache/nemu-debs
    cp -r /boot/firmware/. "$boot/"
    rm -f "$boot"/initramfs*
    ;;
  vm)
    apt-get install -y -q linux-image-arm64
    cp -L /vmlinuz "$boot/vmlinuz"
    cp -L /initrd.img "$boot/initrd.img"
    ;;
esac
find /boot -mindepth 1 -delete
cp -r "${RECIPE_DIR}/files/${RECIPE_PARAM_BOARD}/boot/." "$boot/"
ls -la "$boot"
