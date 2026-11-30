#!/usr/bin/env bash
# Fails when the Rust toolchain pins disagree. platform/rust-toolchain.toml's
# channel is the pin; the nemu-core image's rust base tag and every
# `toolchain:` in the publish-release workflow must name the same version.
#
# Usage: check-toolchain-pin.sh [repo-root]
# Without an argument it checks this checkout.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${1:-$(cd "$here/../../.." && pwd)}"
toolchain="$root/platform/rust-toolchain.toml"
dockerfile="$root/platform/core/Dockerfile"
workflow="$root/.github/workflows/publish-release.yml"

channel="$(sed -nE 's/^channel[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$toolchain")"
if [[ -z "$channel" ]]; then
  echo "toolchain pin: no channel in $toolchain" >&2
  exit 1
fi

failed=0
# expect <file> <what> <found versions...>
expect() {
  local file="$1" what="$2"
  shift 2
  if [[ $# -eq 0 ]]; then
    echo "toolchain pin: no $what in $file" >&2
    failed=1
    return
  fi
  local version
  for version in "$@"; do
    if [[ "$version" != "$channel" ]]; then
      echo "toolchain pin: $file $what is $version, rust-toolchain.toml says $channel" >&2
      failed=1
    fi
  done
}

mapfile -t images < <(sed -nE 's/^FROM[[:space:]]+rust:([0-9][^-[:space:]]*).*/\1/p' "$dockerfile")
expect "$dockerfile" "rust base image tag" "${images[@]}"

mapfile -t workflow_pins < <(sed -nE 's/^[[:space:]]*toolchain:[[:space:]]*"?([^"[:space:]]+)"?.*/\1/p' "$workflow")
expect "$workflow" "toolchain" "${workflow_pins[@]}"

if [[ "$failed" -eq 0 ]]; then
  echo "ok - toolchain pin"
fi
exit "$failed"
