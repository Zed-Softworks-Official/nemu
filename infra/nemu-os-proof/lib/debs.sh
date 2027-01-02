# Sourced by `run` steps, which run in the build container.
# shellcheck shell=bash

# Rebuild the layer when the pins change.
echo pins.env >>"${RUGIX_REBUILD_IF_CHANGED}"
echo lib/debs.sh >>"${RUGIX_REBUILD_IF_CHANGED}"
# shellcheck source=infra/nemu-os-proof/pins.env
source "${RUGIX_PROJECT_DIR}/pins.env"

# fetch_debs <list of "URL SHA-256" lines> <directory in the image>
fetch_debs() {
  local url sum file dir="${RUGIX_ROOT_DIR}$2"
  mkdir -p "$dir"
  while read -r url sum; do
    [ -n "$url" ] || continue
    file="$dir/$(basename "$url")"
    curl -fsSL --retry 5 --retry-all-errors -o "$file" "$url"
    echo "$sum  $file" | sha256sum --check --quiet
  done <<<"$1"
}
