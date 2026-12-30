#!/bin/bash
set -euo pipefail

# /etc/systemd/system is on the data partition and shared by both slots. Links
# that `systemctl enable` made while building belong to the image, so they move
# to the vendor directory, which each slot has its own copy of.
cd /etc/systemd/system
find . -type l -print0 | while IFS= read -r -d '' link; do
  target="/usr/lib/systemd/system/$link"
  mkdir -p "$(dirname "$target")"
  [ -e "$target" ] || [ -L "$target" ] || cp -P "$link" "$target"
  rm "$link"
done
find . -mindepth 1 -type d -empty -delete
if [ -n "$(ls -A)" ]; then
  echo "left in /etc/systemd/system:" >&2
  find . >&2
  exit 1
fi

apt-get clean
rm -rf /var/lib/apt/lists/* /var/log/*.log /var/log/apt /usr/share/doc /usr/share/man
