#!/bin/bash
# Puts the roots that Matter devices are checked against into the image, so
# that first start needs no other download than the Release.
set -euo pipefail
echo matter-roots.sha256 >>"$RUGIX_REBUILD_IF_CHANGED"
list=$RUGIX_PROJECT_DIR/matter-roots.sha256
commit=$(sed -n 's/^# connectedhomeip \([0-9a-f]\{40\}\) .*/\1/p' "$list")
roots=$RUGIX_ROOT_DIR/usr/share/nemu-os/first-start/matter

source=$(mktemp -d)
trap 'rm -rf "$source"' EXIT
git init -q "$source/repo"
cd "$source/repo"
git sparse-checkout set --no-cone /credentials/production/
git remote add origin https://github.com/project-chip/connectedhomeip.git
git config remote.origin.promisor true
git fetch -q --depth 1 --filter=tree:0 origin "$commit"
git checkout -q FETCH_HEAD
ln -s paa-root-certs credentials/production/paa
ln -s cd-certs credentials/production/cd

cd credentials/production
grep -v '^#' "$list" | sha256sum --check --quiet
mkdir -p "$roots/paa-roots" "$roots/cd-roots"
grep -v '^#' "$list" | while read -r _ file; do
  install -m 0644 "$file" "$roots/${file%%/*}-roots/"
done
