#!/bin/bash
set -euo pipefail

# Rugix Ctrl partitions and formats with fdisk, e2fsprogs and dosfstools.
apt-get install -y -q \
  /var/cache/nemu-debs/*.deb \
  avahi-daemon bluez curl dbus dosfstools e2fsprogs fdisk iproute2 jq \
  libnss-mdns network-manager openssl procps systemd-timesyncd \
  wireless-regdb wpasupplicant
rm -rf /var/cache/nemu-debs

cp -R "$RECIPE_DIR/files/." /

# mDNS only: a wide-area lookup listens on a port of its own.
sed -i 's/^#*enable-wide-area=.*/enable-wide-area=no/' /etc/avahi/avahi-daemon.conf
grep -qx enable-wide-area=no /etc/avahi/avahi-daemon.conf

echo nemu >/etc/hostname
printf '127.0.0.1 localhost\n127.0.1.1 nemu\n::1 localhost ip6-localhost ip6-loopback\n' >/etc/hosts
# Rugix Ctrl mounts everything and keeps the machine ID.
: >/etc/fstab
: >/etc/machine-id

# Core's user in its container (platform/core/Dockerfile).
useradd --uid 10001 --user-group --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin --comment "Nemu Core" nemu-core

systemctl "$RECIPE_PARAM_BLUETOOTHD" bluetooth.service
systemctl mask getty@.service serial-getty@.service console-getty.service
# Packages change only with the System slot.
systemctl disable apt-daily.timer apt-daily-upgrade.timer dpkg-db-backup.timer
