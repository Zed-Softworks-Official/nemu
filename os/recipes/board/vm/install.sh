# shellcheck shell=bash disable=SC2154
apt-get install -y -q linux-image-arm64
cp -L /vmlinuz "$boot/vmlinuz"
cp -L /initrd.img "$boot/initrd.img"
