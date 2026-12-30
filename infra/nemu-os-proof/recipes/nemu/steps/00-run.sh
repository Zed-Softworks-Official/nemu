#!/bin/bash
# build.sh writes .generated/installer: the repository's installer with
# installer.patch applied, and the files it expects beside it.
set -euo pipefail
echo .generated/installer >>"${RUGIX_REBUILD_IF_CHANGED}"
cp -R "${RECIPE_DIR}/files/." "${RUGIX_ROOT_DIR}/"
cp -R "${RUGIX_PROJECT_DIR}/.generated/installer" "${RUGIX_ROOT_DIR}/usr/lib/nemu-os/installer"
chown -R 0:0 "${RUGIX_ROOT_DIR}/usr/lib/nemu-os"
