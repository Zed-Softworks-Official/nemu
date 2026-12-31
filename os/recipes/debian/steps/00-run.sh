#!/bin/bash
# Not core/debian-bootstrap: in Rugix Bakery v0.9.6 its `snapshot` parameter
# leaves out the updates and security suites.
set -euo pipefail
source "$RUGIX_PROJECT_DIR/lib/locked.sh"

snapshot=$(jq -r .debianSnapshot "$lock")
archive="https://snapshot.debian.org/archive"
# Release files of a snapshot expire.
deb="deb [check-valid-until=no]"

mmdebstrap \
  --skip=check/qemu \
  --architectures=arm64 \
  --include=ca-certificates \
  --aptopt='APT::Install-Recommends "false"' \
  --aptopt='Acquire::Retries "5"' \
  trixie "$RUGIX_ROOT_DIR" \
  "$deb $archive/debian/$snapshot/ trixie main" \
  "$deb $archive/debian/$snapshot/ trixie-updates main" \
  "$deb $archive/debian-security/$snapshot/ trixie-security main"
