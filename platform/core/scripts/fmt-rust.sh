#!/usr/bin/env bash
# Formats every Core workspace crate except the Updater, which `@nemu/updater`
# formats itself. The crate list comes from `cargo metadata`, so a new crate is
# formatted without editing this script. Extra arguments go to `cargo fmt`
# (for example `-- --check`).

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
manifest="$(cd "$here/../.." && pwd)/Cargo.toml"

packages=()
while IFS= read -r package; do
  packages+=(-p "$package")
done < <(
  cargo metadata --format-version 1 --no-deps --manifest-path "$manifest" |
    jq -r '.packages[].name | select(. != "updater")'
)

exec cargo fmt --manifest-path "$manifest" "${packages[@]}" "$@"
