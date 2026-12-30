#!/bin/bash
set -euo pipefail

# fdisk, e2fsprogs and dosfstools are what Rugix Ctrl partitions and formats
# with at first start.
apt-get install -y -q \
  /var/cache/nemu-debs/*.deb \
  avahi-daemon bluez curl dbus dosfstools e2fsprogs fdisk initramfs-tools \
  iproute2 jq libnss-mdns network-manager openssh-server openssl procps python3 \
  systemd-timesyncd wireless-regdb wpasupplicant
rm -rf /var/cache/nemu-debs

cp -R "${RECIPE_DIR}/files/." /
chmod 0644 /etc/rugix/*.toml

echo nemu >/etc/hostname
printf '127.0.0.1 localhost\n127.0.1.1 nemu\n::1 localhost ip6-localhost ip6-loopback\n' >/etc/hosts
# Rugix Ctrl mounts everything. It also restores the machine ID.
: >/etc/fstab
: >/etc/machine-id
# Each Controller makes its own host keys at first start.
rm -f /etc/ssh/ssh_host_*
systemctl enable NetworkManager-wait-online.service systemd-time-wait-sync.service
