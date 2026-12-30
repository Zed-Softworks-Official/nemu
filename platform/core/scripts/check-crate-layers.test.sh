#!/usr/bin/env bash
# Tests check-crate-layers.sh against hand-written `cargo metadata` shapes:
# the agreed layering passes, and each kind of forbidden edge fails.
#
# Usage: check-crate-layers.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
check="$here/check-crate-layers.sh"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

failed=0
fail() {
  echo "not ok - $*" >&2
  failed=1
}

# metadata <extra edges...>: the agreed layering, plus "from:to[:kind]" edges.
metadata() {
  local edges='
    nemu:nemu-api nemu:nemu-relay nemu:nemu-mqtt nemu:nemu-home
    nemu:nemu-protocol nemu:nemu-db
    nemu-api:nemu-home nemu-api:nemu-protocol
    nemu-relay:nemu-home nemu-relay:nemu-protocol
    nemu-mqtt:nemu-home
    nemu-home:nemu-db nemu-home:nemu-system
    nemu-home:nemu-backup-format
    archiver:nemu-backup-format
    nemu-home:serde'
  local packages="nemu nemu-api nemu-relay nemu-mqtt nemu-home nemu-protocol nemu-db nemu-system updater log-reader nemu-local-link archiver restarter nemu-backup-format"
  local edge extra=()
  for edge in "$@"; do
    case "$edge" in
      +*) packages+=" ${edge#+}" ;;
      -*) packages="$(tr ' ' '\n' <<<"$packages" | grep -vxF "${edge#-}" | tr '\n' ' ')" ;;
      *) extra+=("$edge") ;;
    esac
  done
  # shellcheck disable=SC2086
  printf '%s\n' $edges "${extra[@]}" | jq -R -s --arg packages "$packages" '
    (split("\n") | map(select(length > 0) | split(":"))) as $edges
    | {packages: ($packages | split(" ") | map(select(length > 0)) | map(. as $name | {
        name: $name,
        dependencies: [$edges[] | select(.[0] == $name)
          | {name: .[1], kind: (if .[2] == "dev" then "dev" else null end)}]
      }))}'
}

passes() {
  local name="$1"
  shift
  metadata "$@" >"$scratch/metadata.json"
  "$check" "$scratch/metadata.json" >/dev/null 2>&1 || fail "$name: the check rejected it"
}

fails() {
  local name="$1"
  shift
  metadata "$@" >"$scratch/metadata.json"
  if "$check" "$scratch/metadata.json" >/dev/null 2>&1; then
    fail "$name: the check accepted it"
  fi
}

passes "the agreed layering"
passes "updater depends on local-link" updater:nemu-local-link
passes "restarter depends on updater" restarter:updater
fails "relay depends on api" nemu-relay:nemu-api
fails "api depends on relay" nemu-api:nemu-relay
fails "api depends on mqtt" nemu-api:nemu-mqtt
fails "mqtt depends on relay" nemu-mqtt:nemu-relay
fails "mqtt depends on protocol" nemu-mqtt:nemu-protocol
fails "relay reaches api through a dev-dependency" nemu-relay:nemu-api:dev
fails "home depends on a transport" nemu-home:nemu-api
fails "home depends on protocol" nemu-home:nemu-protocol
fails "protocol has a workspace dependency" nemu-protocol:nemu-db
fails "db has a workspace dependency" nemu-db:nemu-home
fails "system has a workspace dependency" nemu-system:nemu-db
fails "a transport depends on system" nemu-api:nemu-system
fails "updater depends on home" updater:nemu-home
fails "log-reader has a workspace dependency" log-reader:nemu-home
fails "restarter depends on home" restarter:nemu-home
fails "backup-format has a workspace dependency" nemu-backup-format:nemu-db
fails "local-link has a workspace dependency" nemu-local-link:nemu-home
fails "a crate with no layer" +nemu-extra
fails "a missing crate" -nemu-mqtt

if [ "$failed" -eq 0 ]; then
  echo "ok - check-crate-layers"
fi
exit "$failed"
