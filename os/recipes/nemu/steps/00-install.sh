#!/bin/bash
# Installs files/ and enables every unit in it that has an [Install] section.
set -euo pipefail
cp -R "$RECIPE_DIR/files/." /
chmod 0755 /usr/lib/nemu-os/* /etc/rugix/hooks/boot/post-init/*
for unit in "$RECIPE_DIR"/files/usr/lib/systemd/system/*; do
  ! grep -qx '\[Install\]' "$unit" || systemctl enable "$(basename "$unit")"
done
