#!/usr/bin/env bash
# Builds the Nemu OS image and update bundle for one board from lock.json.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: os/build.sh BOARD [--os-version VERSION] [--build HASH] [--cache]
       os/build.sh BOARD --packages

BOARD is pi5 or vm. Writes to os/out/BOARD/.

  --os-version  the OS version, 0.MINOR.PATCH [0.0.0]
  --build       what identifies the recipe [the git tree hash of os/ as it is
                on disk]
  --cache       start from the layers of the last --cache build and keep this
                one's, several GB each time, in the volume nemu-os-bakery
  --packages    write only dpkg-status, dpkg's own list of the packages in the
                image. Makes no image and takes a minute or two
EOF
}
die() { echo "error: $*" >&2; exit 1; }

board='' os_version=0.0.0 build='' cache='' packages=''
while [ $# -gt 0 ]; do
  case "$1" in
    pi5 | vm) board=$1; shift ;;
    --os-version) os_version=${2:-}; shift 2 ;;
    --build) build=${2:-}; shift 2 ;;
    --cache) cache=1; shift ;;
    --packages) packages=1; shift ;;
    -h | --help) usage; exit ;;
    *) usage >&2; exit 2 ;;
  esac
done
[ -n "$board" ] || { usage >&2; exit 2; }
[ -z "$cache" ] || [ -z "$packages" ] || die "--packages can't use --cache"
[[ "$os_version" =~ ^0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "'$os_version' is not an OS version, 0.MINOR.PATCH"

if [ -z "$build" ] && [ -z "$packages" ]; then
  index=$(mktemp -d)
  trap 'rm -rf "$index"' EXIT
  GIT_INDEX_FILE=$index/index git add --all .
  build=$(GIT_INDEX_FILE=$index/index git write-tree --prefix=os/)
fi

bakery_image=$(jq -r .bakery lock.json)
snapshot=$(jq -r .debianSnapshot lock.json)
# snapshot.debian.org answers a time it hasn't reached yet with the latest state.
jq -e '.debianSnapshot | test("^[0-9]{8}T[0-9]{6}Z$") and . < (now - 86400 | strftime("%Y%m%dT%H%M%SZ"))' lock.json >/dev/null ||
  die "debianSnapshot $snapshot in lock.json must be a time like 20261115T000000Z, at least a day ago"
source_date=$(sed -E 's/(....)(..)(..)T(..)(..)(..)Z/\1-\2-\3T\4:\5:\6Z/' <<<"$snapshot")

mkdir -p .generated
jq -n --arg osVersion "$os_version" --arg board "$board" --arg build "$build" '$ARGS.named' >.generated/release.json

docker pull --quiet "$bakery_image" >/dev/null || die "can't fetch $bakery_image, pinned in os/lock.json"
image=$(docker inspect --format '{{.Id}}' "$bakery_image")
drop_cache() { docker volume rm --force nemu-os-bakery >/dev/null; }
[ -n "$cache" ] || drop_cache

out=out/$board work=build/$board name=nemu-os-$board
# In the container: on Linux, a build that stopped halfway leaves files of root.
docker run --rm -v "$PWD:/project" -w /project --entrypoint rm "$image" -rf "$out" "$work"
mkdir -p "$out"
# Emulated, unpacking xz takes most of an OS update's time.
bundle_args=()
[ "$board" != vm ] || bundle_args=(--disable-compression)
# The layers live in a volume. A directory shared from a Mac drops file
# capabilities and ACLs.
bake() {
  docker run --rm --privileged \
    -v "$PWD:/project" \
    -v "$PWD:/run/rugix/bakery/context:ro" \
    -v nemu-os-bakery:/project/.rugix \
    -e "RUGIX_HOST_PROJECT_DIR=$PWD" -e "RUGIX_BAKERY_IMAGE=$image" \
    "$image" bake "$@"
}

if [ -n "$packages" ]; then
  bake layer --arch arm64 "$board" --source-date "$source_date"
  # The volume holds only this build's layers, and the board's is the last one.
  docker run --rm -v nemu-os-bakery:/layers:ro --entrypoint bash "$image" -euo pipefail -c '
    layer=$(ls -t /layers/rules/*/archive.tar | head -n 1)
    tar -xOf "$layer" ./roots/system/var/lib/dpkg/status
  ' >"$out/dpkg-status"
  drop_cache
  exit
fi

bake system "$board" --output "/project/$work" \
  --artifact system.img --artifact system.rugixb --source-date "$source_date" \
  ${bundle_args[@]+"${bundle_args[@]}"}

docker run --rm -v "$PWD:/project" -w /project --entrypoint bash "$image" -euo pipefail -c '
  work=$1 out=$2 name=$3 owner=$4
  trap "chown -R $owner out build" EXIT
  cp .generated/release.json "$out/"
  system=$(sfdisk -J "$work/system.img" | jq ".partitiontable.partitions[-1].start * 512")
  debugfs -R "cat /usr/share/nemu-os/packages.tsv" "$work/system.img?offset=$system" 2>/dev/null >"$out/$name.packages.tsv"
  [ -s "$out/$name.packages.tsv" ] || { echo "error: the image has no package list" >&2; exit 1; }
  xz -T0 -3 --stdout "$work/system.img" >"$out/$name.img.xz"
  mv "$work/system.rugixb" "$out/$name.rugixb"
  chmod 0644 "$out/$name.rugixb"
  rm -rf "$work"
  rugix-bundler hash "$out/$name.rugixb" >"$out/$name.rugixb-hash" 2>/dev/null
  for file in "$out/$name.img.xz" "$out/$name.rugixb"; do
    # The limit of a GitHub release asset.
    [ "$(stat -c %s "$file")" -lt $((2 << 30)) ] || { echo "error: $file has reached 2 GiB" >&2; exit 1; }
  done
  (cd "$out" && sha256sum "$name".* >SHA256SUMS)
  ls -l "$out"
' - "$work" "$out" "$name" "$(id -u):$(id -g)"
[ -n "$cache" ] || drop_cache
