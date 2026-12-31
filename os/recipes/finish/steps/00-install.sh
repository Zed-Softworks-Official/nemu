#!/bin/bash
# /etc/systemd/system is on the data partition and shared by both slots. The
# links `systemctl enable` and `mask` made while building belong to the image, so
# they move to the vendor directory, which each slot has its own copy of.
set -euo pipefail
cd /etc/systemd/system
find . -type l -print0 | while IFS= read -r -d '' link; do
  mkdir -p "/usr/lib/systemd/system/$(dirname "$link")"
  mv -f "$link" "/usr/lib/systemd/system/$link"
done
find . -mindepth 1 -type d -empty -delete
if [ -n "$(ls -A)" ]; then
  echo "left in /etc/systemd/system:" >&2
  find . >&2
  exit 1
fi
