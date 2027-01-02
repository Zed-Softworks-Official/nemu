#!/bin/bash
set -euo pipefail
source "${RUGIX_PROJECT_DIR}/lib/debs.sh"
fetch_debs "$RUGIX_DEBS" /var/cache/nemu-debs
