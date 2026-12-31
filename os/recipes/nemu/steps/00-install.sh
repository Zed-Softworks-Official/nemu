#!/bin/bash
# Installs files/ and enables every unit in it.
set -euo pipefail
cp -R "$RECIPE_DIR/files/." /
chmod 0755 /usr/lib/nemu-os/*
for unit in "$RECIPE_DIR"/files/usr/lib/systemd/system/*; do
  systemctl enable "$(basename "$unit")"
done
