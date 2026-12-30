#!/bin/bash
set -euo pipefail
source "${RUGIX_PROJECT_DIR}/lib/debs.sh"
if [ "${RECIPE_PARAM_BOARD}" = pi5 ]; then
  fetch_debs "$RPI_DEBS" /var/cache/nemu-debs
fi
cp -R "${RECIPE_DIR}/files/${RECIPE_PARAM_BOARD}/etc/." "${RUGIX_ROOT_DIR}/etc/"
chown -R 0:0 "${RUGIX_ROOT_DIR}/etc/nemu-os"
