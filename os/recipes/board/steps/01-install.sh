#!/bin/bash
set -euo pipefail
boot="$RUGIX_LAYER_DIR/roots/boot"
mkdir -p "$boot"

apt-get update -q
# shellcheck source=/dev/null
source "$RECIPE_DIR/$RECIPE_PARAM_BOARD/install.sh"

find /boot -mindepth 1 -delete
cp -r "$RECIPE_DIR/$RECIPE_PARAM_BOARD/boot/." "$boot/"
rm -rf /var/cache/nemu-debs
