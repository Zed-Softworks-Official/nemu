# Sourced by `run` steps, which run in the build container.
# shellcheck shell=bash

lock="$RUGIX_PROJECT_DIR/lock.json"
printf '%s\n' lock.json lib/locked.sh >>"$RUGIX_REBUILD_IF_CHANGED"

# fetch_locked GROUP: puts the group's packages in /var/cache/nemu-debs of the image.
fetch_locked() {
  local packages name version url sha256 file got dir="$RUGIX_ROOT_DIR/var/cache/nemu-debs"
  packages=$(jq -r --arg group "$1" \
    '.packages[] | select(.group == $group) | [.name, .version, .url, .sha256] | @tsv' "$lock")
  mkdir -p "$dir"
  [ -n "$packages" ] || return 0
  while IFS=$'\t' read -r name version url sha256; do
    file="$dir/$name.deb"
    curl -fsSL --retry 5 --retry-connrefused -o "$file" "$url" ||
      locked_error "$name $version" "can't be fetched from $url"
    got=$(sha256sum "$file" | cut -d' ' -f1)
    [ "$got" = "$sha256" ] || locked_error "$name $version" "has SHA-256 $got, not $sha256"
    got=$(dpkg-deb -f "$file" Package Version | sed 's/^[^:]*: //' | paste -sd' ')
    [ "$got" = "$name $version" ] || locked_error "$name $version" "is $got at $url"
  done <<<"$packages"
}

locked_error() {
  echo "error: $1, pinned in os/lock.json, $2" >&2
  exit 1
}
