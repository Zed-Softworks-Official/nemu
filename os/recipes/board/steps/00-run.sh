#!/bin/bash
set -euo pipefail
source "$RUGIX_PROJECT_DIR/lib/locked.sh"
fetch_locked "$RECIPE_PARAM_BOARD"

echo .generated/release.json >>"$RUGIX_REBUILD_IF_CHANGED"
install -D -m 0644 "$RUGIX_PROJECT_DIR/.generated/release.json" "$RUGIX_ROOT_DIR/etc/nemu-os/release.json"
