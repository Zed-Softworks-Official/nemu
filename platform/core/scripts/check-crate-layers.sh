#!/usr/bin/env bash
# Fails when the Core workspace's crate graph breaks the dependency direction
# ADR-0038 agrees on:
#
#   core     -> any workspace crate
#   api      -> home, protocol
#   relay    -> home, protocol
#   mqtt     -> home
#   home     -> db, system, backup-format
#   protocol -> (none)
#   db       -> (none)
#   system   -> (none)
#   updater  -> local-link
#   archiver -> db, updater, backup-format
#   restarter -> updater
#   backup-format -> (none)
#   local-link -> (none)
#
# Every dependency kind counts (normal, build and dev), so a transport can't
# reach another transport through its tests either. A workspace crate missing
# from the policy below fails too: adding a crate means deciding its layer.
#
# Usage: check-crate-layers.sh [metadata.json]
# Without an argument it reads `cargo metadata` for platform/Cargo.toml.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
manifest="$(cd "$here/../.." && pwd)/Cargo.toml"

# package name -> space-separated workspace packages it may depend on.
# "*" allows every workspace crate.
declare -A allowed=(
  [nemu]="*"
  [nemu-api]="nemu-home nemu-protocol"
  [nemu-relay]="nemu-home nemu-protocol"
  [nemu-mqtt]="nemu-home"
  [nemu-home]="nemu-db nemu-system nemu-backup-format"
  [nemu-protocol]=""
  [nemu-db]=""
  [nemu-system]=""
  [updater]="nemu-local-link"
  [archiver]="nemu-db updater nemu-backup-format"
  [restarter]="updater"
  [nemu-backup-format]=""
  [log-reader]=""
  [nemu-local-link]=""
)

if [ "$#" -ge 1 ]; then
  metadata="$(cat "$1")"
else
  if [ ! -f "$manifest" ]; then
    echo "not ok - no workspace manifest at $manifest" >&2
    exit 1
  fi
  metadata="$(cargo metadata --format-version 1 --no-deps --manifest-path "$manifest")"
fi

failed=0
fail() {
  echo "not ok - $*" >&2
  failed=1
}

members="$(jq -r '.packages[].name' <<<"$metadata")"

for expected in "${!allowed[@]}"; do
  grep -qxF "$expected" <<<"$members" || fail "workspace has no $expected crate"
done

# "<package> <dependency> <kind>" for every dependency on a workspace crate.
edges="$(jq -r '
  [.packages[].name] as $members
  | .packages[]
  | .name as $from
  | .dependencies[]
  | select(.name as $to | $members | index($to))
  | "\($from) \(.name) \(.kind // "normal")"
' <<<"$metadata")"

while IFS= read -r package; do
  [ -n "$package" ] || continue
  [ -n "${allowed[$package]+set}" ] ||
    fail "$package has no layer in check-crate-layers.sh"
done <<<"$members"

while IFS=' ' read -r from to kind; do
  [ -n "$from" ] || continue
  [ -n "${allowed[$from]+set}" ] || continue
  rule="${allowed[$from]}"
  [ "$rule" = "*" ] && continue
  [[ " $rule " == *" $to "* ]] ||
    fail "$from depends on $to ($kind), which its layer forbids"
done <<<"$edges"

if [ "$failed" -eq 0 ]; then
  echo "ok - crate layers"
fi
exit "$failed"
