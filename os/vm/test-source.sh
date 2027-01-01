#!/usr/bin/env bash
# Runs this checkout's Updater in the VM and offers it OS releases from a test
# source that nothing else can reach.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage: os/vm/test-source.sh COMMAND

  build         build this checkout's Updater, and the program that signs what
                the test source serves
  bundle KIND   make an update bundle from out/vm/nemu-os-vm.rugixb with an OS
                version and a build of its own:
                  good       nothing else differs. One patch version newer
                  no-docker  Docker is disabled. Two patch versions newer
  offer KIND    offer that bundle on both Release channels, and the live Stable
                Release, signed with a throwaway key
  inject        make the Updater of "build" the one that runs in the VM, and
                point it at the test source. Needs an offer, which the
                Updater prepares at once
  check         make the Updater look for releases within a minute

Everything is in out/vm/test-source/. The guest reaches it at
http://10.0.2.2:8000/test-source. "build" keeps what it compiled in the volume
nemu-os-cargo.
EOF
}

files=out/vm/test-source
url=http://10.0.2.2:8000/test-source
# Its glibc is older than the image's, as that of the published Updater is.
rust=rust:$(sed -n 's/^channel = "\(.*\)"$/\1/p' ../platform/rust-toolchain.toml)-slim-bookworm

build() {
  mkdir -p "$files"
  docker run --rm -v "$PWD/../platform:/src/platform:ro" -v "$PWD/$files:/out" \
    -v nemu-os-cargo:/cargo -e CARGO_HOME=/cargo/home -e CARGO_TARGET_DIR=/cargo/target \
    -w /src "$rust" bash -euo pipefail -c '
      cargo build --quiet --release --locked --bin updater --bin publish-os-release \
        --manifest-path platform/updater/Cargo.toml
      install -o "$1" -g "$2" /cargo/target/release/{updater,publish-os-release} /out/
    ' - "$(id -u)" "$(id -g)"
}

# Changes files inside the finished system partition, so no second image has to
# be built.
bundle() {
  local newer unit edits='' units=/usr/lib/systemd/system
  case "$1" in
    good) newer=1 ;;
    no-docker)
      newer=2
      for unit in docker.service docker.socket; do
        edits+="rm $units/$unit"$'\n'"symlink $units/$unit /dev/null"$'\n'
      done
      ;;
    *) usage >&2; exit 2 ;;
  esac
  rm -rf "${files:?}/$1"
  mkdir -p "$files/$1"
  jq --argjson newer "$newer" --arg build "test-$1" \
    '.osVersion |= (split(".") | .[2] |= "\(tonumber + $newer)" | join(".")) | .build = $build' \
    out/vm/release.json >"$files/$1/release.json"
  ln -s ../../nemu-os-vm.img.xz "$files/$1/"
  docker run --rm -i --user "$(id -u):$(id -g)" -v "$PWD/out/vm:/out" --entrypoint bash \
    "$(jq -r .bakery lock.json)" -euo pipefail -c '
      new=$1 name=nemu-os-vm.rugixb identity=/etc/nemu-os/release.json
      cd "$(mktemp -d)"
      { printf "rm %s\nwrite %s %s\n" "$identity" "$new/release.json" "$identity"; cat; } >edits
      rugix-bundler unpack "/out/$name" bundle 2>/dev/null
      system=$(echo bundle/payloads/partition-[45].img)
      # debugfs says nothing about a failed edit in its exit status.
      debugfs -w -f edits "$system" >/dev/null 2>&1
      e2fsck -fn "$system" >/dev/null 2>&1
      cmp "$new/release.json" <(debugfs -R "cat $identity" "$system" 2>/dev/null)
      rugix-bundler bundle bundle "$new/$name" >"$new/$name-hash" 2>/dev/null
    ' - "/out/test-source/$1" <<<"$edits"
}

offer() {
  local channel new=$files/releases.new
  [ -e "$files/$1/release.json" ] || { usage >&2; exit 2; }
  [ -s "$files/key" ] || (umask 077 && openssl rand -base64 32 >"$files/key")
  curl -fsSL --retry 3 -o "$files/live.json" https://get.nemu.sh/releases/stable.json
  jq -n --arg releaseKey "$(cat recipes/nemu/files/usr/share/nemu-os/first-start/release-public-key)" \
    --arg filesUrl "$url/$1" --arg dir "/out/test-source/$1" --argjson issuedAt "$(date +%s)" \
    '{$releaseKey, $filesUrl, $issuedAt, withdrawn: [], releases: {stable: "/out/test-source/live.json"},
      build: ({
        identity: "release.json",
        bundle: "nemu-os-vm.rugixb",
        bundleHash: "nemu-os-vm.rugixb-hash",
        image: "nemu-os-vm.img.xz"
      } | map_values("\($dir)/\(.)"))}' |
    NEMU_RELEASE_SIGNING_KEY=$(cat "$files/key") docker run --rm -i --network none \
      -e NEMU_RELEASE_SIGNING_KEY -v "$PWD/out/vm:/out:ro" \
      "$rust" /out/test-source/publish-os-release test-source >"$files/source.json"
  rm -rf "$new"
  mkdir -p "$new/os"
  for channel in canary stable; do
    jq -r --arg channel "$channel" '.osManifests[$channel]' "$files/source.json" | base64 -d >"$new/os/$channel.json"
  done
  jq -r .releaseManifests.stable "$files/source.json" | base64 -d >"$new/stable.json"
  rm -rf "$files/releases"
  mv "$new" "$files/releases"
}

# Runs in /opt/nemu/updater.
due="jq '.lastHourlyCheck = 0' installed-release.json >installed-release.json.new
mv installed-release.json.new installed-release.json"
check() { vm/vm.sh run <<<"set -e; cd /opt/nemu/updater; $due"; }

# Leaves what an Update leaves: a new generation beside the old ones, which the
# wrapper starts. Its hourly check is due, or it would wait for up to an hour.
inject() {
  local key
  key=$(jq -er .publicKey "$files/source.json")
  vm/vm.sh run 180 <<EOF
set -euo pipefail
cd /opt/nemu/updater
systemctl stop nemu-updater
rm -f ../run/updater.sock
generation=\$((\$(cat wrapper-generation) + 1))
curl -fsS -o "bin/\$generation" $url/updater
chmod 0755 "bin/\$generation"
echo "\$generation" >wrapper-generation
echo '$key' >release-public-key
$due
mkdir -p /etc/systemd/system/nemu-updater.service.d
printf '[Service]\nEnvironment=NEMU_RELEASE_BASE_URL=%s\n' $url \
  >/etc/systemd/system/nemu-updater.service.d/test-source.conf
systemctl daemon-reload
systemctl start nemu-updater
# The wrapper starts an older generation when this one doesn't stay up.
for try in {1..60}; do
  sleep 2
  daemon=\$(pgrep -P "\$(systemctl show --property MainPID --value nemu-updater)") || continue
  ! cmp -s "/proc/\$daemon/exe" "bin/\$generation" || [ ! -S ../run/updater.sock ] || exit 0
done
journalctl -b -u nemu-updater --no-pager | tail -n 40
exit 1
EOF
}

case "${1:-}" in
  build | inject | check) "$1" ;;
  bundle | offer) "$1" "${2:-}" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
