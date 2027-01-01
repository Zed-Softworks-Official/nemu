#!/usr/bin/env bash
# A private release source for one test Controller, run on a maintainer's
# computer. docs/deployment/os-test-source.md says how to point a Controller at
# it and back.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/os-test-source.sh serve DIRECTORY [--withdraw VERSION]... [--url URL] [--port PORT]
       scripts/os-test-source.sh build VERSION good|no-docker|no-start

serve offers the pi5 bundle in DIRECTORY on both Release channels until you stop
it. DIRECTORY is what `build` prints, os/out/pi5, or an unpacked artifact of
a dry run of Publish OS release.
  --withdraw  list an OS version as withdrawn
  --url       how the Controller reaches this computer [http://<LAN address>:PORT]
  --port      [8574]

build makes an update bundle: a good one, one with Docker disabled, or one that
can't start. The last two must never be published.

Both keep everything in .os-test-source/, with the throwaway key that signs.
EOF
}
die() { echo "error: $*" >&2; exit 1; }

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
# shellcheck source=scripts/os-recipe.sh
source scripts/os-recipe.sh
state="${OS_TEST_SOURCE_DIR:-$root/.os-test-source}"

serve() {
  local dir='' url='' port=8574 withdrawn='[]' work="$state/work" key="$state/key"
  while [ $# -gt 0 ]; do
    case "$1" in
      --withdraw) withdrawn=$(jq -c --arg version "$2" '. + [$version]' <<<"$withdrawn"); shift 2 ;;
      --url) url="${2%/}"; shift 2 ;;
      --port) port="$2"; shift 2 ;;
      -*) usage >&2; exit 2 ;;
      *) dir="$(cd "$1" && pwd)"; shift ;;
    esac
  done
  [ -n "$dir" ] || { usage >&2; exit 2; }
  if [ -z "$url" ]; then
    # Connecting a UDP socket sends nothing. It only picks the interface.
    url="http://$(python3 -c 'import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.connect(("192.0.2.1", 9))
print(s.getsockname()[0])'):$port" || die "can't find this computer's LAN address; pass --url"
  fi

  mkdir -p "$state"
  if [ ! -s "$key" ]; then
    (umask 077 && head -c 32 /dev/urandom | base64 >"$key")
  fi
  local planner="${PLANNER:-platform/target/release/publish-os-release}"
  [ -n "${PLANNER:-}" ] ||
    cargo build --quiet --release --locked --bin publish-os-release --manifest-path platform/updater/Cargo.toml

  rm -rf "$work"
  mkdir -p "$work/live" "$work/www/releases/os"
  local channel status releases='{}'
  for channel in canary stable; do
    status=$(curl -sSL -o "$work/live/$channel.json" -w '%{http_code}' \
      "${RELEASE_BASE_URL:-https://get.nemu.sh/releases}/$channel.json")
    case "$status" in
      200) releases=$(jq -c --arg channel "$channel" --arg path "$work/live/$channel.json" \
        '.[$channel] = $path' <<<"$releases") ;;
      404) ;;
      *) die "could not read the live $channel Release manifest: HTTP $status" ;;
    esac
  done

  local release_key
  release_key="${RELEASE_PUBLIC_KEY:-$(sed -n 's/^RELEASE_PUBLIC_KEY="\(.*\)"$/\1/p' scripts/install.sh)}"
  jq -n --arg releaseKey "$release_key" --arg filesUrl "$url/files" --arg dir "$dir" \
    --arg identity "$OS_IDENTITY" --arg bundle "$OS_BUNDLE" \
    --arg bundleHash "$OS_BUNDLE_HASH" --arg image "$OS_IMAGE" \
    --argjson issuedAt "$(date +%s)" \
    --argjson withdrawn "$withdrawn" --argjson releases "$releases" \
    '{$releaseKey, $filesUrl, $issuedAt, $withdrawn, $releases,
      build: ({$identity, $bundle, $bundleHash, $image} | map_values("\($dir)/\(.)"))}' |
    NEMU_RELEASE_SIGNING_KEY="$(cat "$key")" "$planner" test-source >"$work/source.json"
  for channel in canary stable; do
    jq -r --arg channel "$channel" '.osManifests[$channel]' "$work/source.json" |
      base64 -d >"$work/www/releases/os/$channel.json"
  done
  for channel in $(jq -r '.releaseManifests | keys[]' "$work/source.json"); do
    jq -r --arg channel "$channel" '.releaseManifests[$channel]' "$work/source.json" |
      base64 -d >"$work/www/releases/$channel.json"
  done
  ln -s "$dir" "$work/www/files"

  echo "OS version:            $(jq -r .osVersion "$work/source.json")"
  echo "NEMU_RELEASE_BASE_URL: $url"
  echo "Public key:            $(jq -r .publicKey "$work/source.json")"
  exec python3 -m http.server "$port" --directory "$work/www"
}

build() {
  local version="${1:-}" fault="${2:-}" recipe="$state/recipe" built
  case "$fault" in good | no-docker | no-start) ;; *) usage >&2; exit 2 ;; esac
  [ -d "$OS_RECIPE" ] || die "$OS_RECIPE is missing"
  rm -rf "$recipe"
  mkdir -p "$recipe" "$state/bundles"
  git -C "$OS_RECIPE" ls-files --cached --others --exclude-standard -z |
    tar -C "$OS_RECIPE" --null -T - -cf - | tar -C "$recipe" -xf -
  if [ "$fault" != good ]; then
    cp -R scripts/os-test-source/. "$recipe/"
    grep -qx "\[systems\.$OS_BOARD\]" "$recipe/rugix-bakery.toml" ||
      die "rugix-bakery.toml has no [systems.$OS_BOARD] to break"
    awk -v header="[systems.$OS_BOARD]" -v fault="$fault" \
      '{ print } $0 == header { printf "mixins = [\"%s\"]\n", fault }' \
      "$recipe/rugix-bakery.toml" >"$recipe/rugix-bakery.toml.new"
    mv "$recipe/rugix-bakery.toml.new" "$recipe/rugix-bakery.toml"
  fi
  # A Controller never installs the build it runs, nor one it declined, so each
  # test bundle needs a build of its own.
  built=$(build_os "$recipe" "$version" "test-$fault-$(date +%s)")
  [ "$fault" != good ] || check_os "$recipe"
  rm -rf "$state/bundles/$version-$fault"
  mv "$built" "$state/bundles/$version-$fault"
  rm -rf "$recipe"
  echo "$state/bundles/$version-$fault"
}

case "${1:-}" in
  serve | build) "$@" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
