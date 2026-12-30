#!/usr/bin/env bash
# Builds the Nemu OS proof: flashable image A and five update bundles.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: ./build.sh [--board pi5|vm] [--snapshot TIMESTAMP] [VARIANT...]

Builds into out/<board>/. VARIANT is any of a, b, no-kernel, panic, hang and
no-docker; all six by default. `a` gives nemu-os-a.img.xz, the others a
.rugixb bundle and its .rugixb-hash.

  --board     pi5 (default), or vm: the same system for a generic UEFI machine
  --snapshot  build from another Debian snapshot than the pinned one, into
              out/<board>-<snapshot>/

Needs arm64 Linux or macOS on Apple silicon, Docker that allows --privileged,
and about 25 GB of free disk. Everything else runs in containers.
EOF
}

board=pi5 snapshot='' variants=()
while [ $# -gt 0 ]; do
  case "$1" in
    --board) board=$2; shift 2 ;;
    --snapshot) snapshot=$2; shift 2 ;;
    -h | --help) usage; exit ;;
    a | b | no-kernel | panic | hang | no-docker) variants+=("$1"); shift ;;
    *) usage >&2; exit 2 ;;
  esac
done
case "$board" in pi5 | vm) ;; *) usage >&2; exit 2 ;; esac
[ ${#variants[@]} -gt 0 ] || variants=(a b no-kernel panic hang no-docker)

# shellcheck source=infra/nemu-os-proof/pins.env
. ./pins.env
out="out/$board${snapshot:+-$snapshot}"
snapshot=${snapshot:-$DEBIAN_SNAPSHOT}
mkdir -p "$out"

# The installer from this checkout, with the proof's patch. `patch` fails the
# build when the installer has moved on.
rm -rf .generated
mkdir -p .generated/installer
cp ../../scripts/install.sh ../../scripts/fetch-matter-roots.sh ../../scripts/matter-roots.sha256 \
  .generated/installer/
patch --quiet --fuzz=0 .generated/installer/install.sh installer.patch
printf '[debian]\nsnapshot = "%s"\n' "$snapshot" >.generated/params.toml

docker pull --quiet "$RUGIX_BAKERY_IMAGE" >/dev/null
image=$(docker inspect --format '{{.Id}}' "$RUGIX_BAKERY_IMAGE")
# The layers live in a volume. A directory shared from a Mac drops file
# capabilities and ACLs.
bakery() {
  docker run --rm --privileged --name "nem569-bakery-$$" \
    -v "$PWD:/project" \
    -v "$PWD:/run/rugix/bakery/context:ro" \
    -v nem569-bakery-cache:/project/.rugix \
    -e "RUGIX_HOST_PROJECT_DIR=$PWD" -e "RUGIX_BAKERY_IMAGE=$image" \
    "$image" "$@"
}

# 20261115T000000Z -> 2026-11-15T00:00:00Z
source_date=$(sed -E 's/(....)(..)(..)T(..)(..)(..)Z/\1-\2-\3T\4:\5:\6Z/' <<<"$snapshot")
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
size() { wc -c <"$1" | tr -d ' '; }
report="$out/report.md"
[ -s "$report" ] || printf '| Artefact | Bytes | Build time | Debian snapshot |\n|---|---|---|---|\n' >"$report"

# Emulated, unpacking xz takes most of an update's time.
bundle_args=()
[ "$board" = pi5 ] || bundle_args=(--disable-compression)
args=(--param-file /project/.generated/params.toml --source-date "$source_date")
# On Linux, what the containers write belongs to root.
own() { docker run --rm -v "$PWD:/project" --entrypoint chown "$image" -R "$(id -u):$(id -g)" /project/build; }
in_cache() {
  docker run --rm --name "nem569-cache-$$" -v nem569-bakery-cache:/cache -w /cache \
    --entrypoint bash "$image" -euc "$1"
}
row() {
  # One row per artefact, the latest build.
  grep -vF "| $1 |" "$report" >"$report.new" || true
  mv "$report.new" "$report"
  printf '| %s | %s | %ss | %s |\n' "$1" "$2" "$3" "$snapshot" >>"$report"
}

# The layers all variants share. What one variant adds on top is several GB,
# so it is dropped again after each: Docker's disk would fill up otherwise. The
# cache starts and ends empty for the same reason.
drop_cache() { docker volume rm --force nem569-bakery-cache >/dev/null; }
drop_cache
start=$SECONDS
bakery bake layer "$board" --arch arm64 "${args[@]}"
in_cache 'find rules -mindepth 1 -maxdepth 2 | sort >keep'
row "(layers they share)" - $((SECONDS - start))

for variant in "${variants[@]}"; do
  echo "== $board $variant"
  start=$SECONDS
  work="build/$board-$variant"
  rm -rf "$work"
  if [ "$variant" = a ]; then artifact=system.img; else artifact=system.rugixb; fi
  bakery bake system "$board-$variant" --output "/project/$work" --artifact "$artifact" "${args[@]}" \
    ${bundle_args[@]+"${bundle_args[@]}"}
  own
  if [ "$variant" = a ]; then
    file=nemu-os-a.img.xz
    # xz from the Bakery image, so the Mac or runner needs none.
    docker run --rm --name "nem569-xz-$$" -v "$PWD:/project" --entrypoint xz "$image" \
      -T0 -3 --force --keep "/project/$work/system.img"
    own
    mv "$work/system.img.xz" "$out/$file"
    echo "nemu-os-a.img: $(size "$work/system.img") bytes unpacked"
  else
    file="nemu-os-$variant.rugixb"
    mv "$work/system.rugixb" "$out/$file"
    docker run --rm --name "nem569-hash-$$" -v "$PWD:/project" --entrypoint rugix-bundler "$image" \
      hash "/project/$out/$file" >"$out/$file-hash"
  fi
  rm -rf "$work"
  in_cache 'find rules -mindepth 1 -maxdepth 2 | sort | comm -13 keep - | xargs -r rm -rf; du -sh .'
  row "$file" "$(size "$out/$file")" $((SECONDS - start))
done

drop_cache
(cd "$out" && sha256 nemu-os-* >SHA256SUMS)
cat "$report"
