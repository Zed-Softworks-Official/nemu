# shellcheck shell=bash disable=SC2154
# raspi-firmware's hooks copy the kernel and the device trees to /boot/firmware.
mkdir -p /boot/firmware
apt-get install -y -q /var/cache/nemu-debs/*.deb
cp -r /boot/firmware/. "$boot/"
# Unused, see config.txt.
rm -f "$boot"/initramfs*
