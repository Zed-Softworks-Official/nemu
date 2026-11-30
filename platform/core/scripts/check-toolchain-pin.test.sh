#!/usr/bin/env bash
# Tests check-toolchain-pin.sh against small hand-written repo trees: agreeing
# pins pass, and a stray version in each pinned file fails.
#
# Usage: check-toolchain-pin.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
check="$here/check-toolchain-pin.sh"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

failed=0

# tree <name> <toolchain channel> <image tag> <workflow toolchains...>
tree() {
  local dir="$scratch/$1" channel="$2" image="$3"
  shift 3
  mkdir -p "$dir/platform/core" "$dir/.github/workflows"
  printf '[toolchain]\nchannel = "%s"\n' "$channel" >"$dir/platform/rust-toolchain.toml"
  printf 'FROM rust:%s-bookworm AS builder\nFROM debian:bookworm-slim AS runtime\n' \
    "$image" >"$dir/platform/core/Dockerfile"
  : >"$dir/.github/workflows/publish-release.yml"
  local pin
  for pin in "$@"; do
    printf '      - uses: dtolnay/rust-toolchain@master\n        with:\n          toolchain: %s\n' \
      "$pin" >>"$dir/.github/workflows/publish-release.yml"
  done
  echo "$dir"
}

passes() {
  if ! bash "$check" "$2" >/dev/null 2>&1; then
    echo "not ok - $1 should pass" >&2
    failed=1
  fi
}

fails() {
  if bash "$check" "$2" >/dev/null 2>&1; then
    echo "not ok - $1 should fail" >&2
    failed=1
  fi
}

passes "agreeing pins" "$(tree agree 1.100.0 1.100.0 1.100.0 1.100.0)"
fails "a stale image tag" "$(tree image 1.101.0 1.100.0 1.101.0)"
fails "a stale workflow toolchain" "$(tree workflow 1.101.0 1.101.0 1.101.0 1.100.0)"
fails "a workflow with no toolchain" "$(tree no-workflow 1.100.0 1.100.0)"
fails "a toolchain file with no channel" "$(
  dir="$(tree no-channel 1.100.0 1.100.0 1.100.0)"
  printf '[toolchain]\n' >"$dir/platform/rust-toolchain.toml"
  echo "$dir"
)"

if [[ "$failed" -eq 0 ]]; then
  echo "ok - check-toolchain-pin"
fi
exit "$failed"
