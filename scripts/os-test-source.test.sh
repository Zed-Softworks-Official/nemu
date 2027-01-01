#!/usr/bin/env bash
# Tests scripts/os-test-source.sh with a stand-in image recipe and a live channel
# signed by a key made here.
#
# Usage: PLANNER=<publish-os-release binary> scripts/os-test-source.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLANNER="$(cd "$(dirname "${PLANNER:?}")" && pwd)/$(basename "$PLANNER")"
tmp=$(mktemp -d)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; rm -rf "$tmp"' EXIT

failed=0
fail() { echo "not ok - $*" >&2; failed=1; }
ok() { echo "ok - $*"; }
expect() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: wanted '$2', got '$3'"; fi; }
sha256() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
free_port() {
  python3 -c 'import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])'
}
up() { curl -s --retry 30 --retry-delay 1 --retry-connrefused -o /dev/null "$1"; }

mkdir -p "$tmp/live" "$tmp/repo/platform" "$tmp/repo/os"
node -e '
const { generateKeyPairSync, sign } = require("node:crypto")
const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const manifest = JSON.stringify({
    platformVersion: "0.2.0",
    services: ["mosquitto", "zigbee2mqtt", "nemu-matter", "postgres", "nemu-core", "valkey"].map(
        (service) => ({ service, image: service, digest: `sha256:${"a".repeat(64)}` })
    ),
    stackFiles: ["docker-compose.yml", "mosquitto/mosquitto.conf"].map((path) => ({ path, contents: "x" })),
    migrations: [],
    updater: { amd64: "eA==", arm64: "eA==" },
})
const signature = sign(null, Buffer.from(manifest), privateKey).toString("base64")
require("node:fs").writeFileSync(process.argv[1], `{"manifest":${manifest},"signature":"${signature}"}`)
console.log(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64"))
' "$tmp/live/canary.json" >"$tmp/real.pub"
live=$(free_port)
python3 -m http.server "$live" --bind 127.0.0.1 --directory "$tmp/live" >/dev/null 2>&1 &
pids+=($!)
up "http://127.0.0.1:$live/"

# A checkout with a stand-in recipe, and this one's scripts.
cp -R "$here" "$tmp/repo/scripts"
cat >"$tmp/repo/os/build.sh" <<'BUILD'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out/pi5
printf '{"osVersion":"%s","board":"pi5","build":"%s"}' "$3" "$5" >out/pi5/release.json
for kind in img.xz rugixb packages.tsv; do echo "$kind" >"out/pi5/nemu-os-pi5.$kind"; done
printf 'sha512-256:%064d\n' 7 >out/pi5/nemu-os-pi5.rugixb-hash
{ cat rugix-bakery.toml; find mixins recipes -type f | sort; } >out/pi5/recipe.txt 2>/dev/null || true
BUILD
printf '#!/bin/sh\ntouch "$(dirname "$0")/out/pi5/checked"\n' >"$tmp/repo/os/check.sh"
chmod +x "$tmp"/repo/os/*.sh
printf '[systems.pi5]\nlayer = "pi5"\n\n[systems.vm]\nlayer = "vm"\n' >"$tmp/repo/os/rugix-bakery.toml"
git -C "$tmp/repo" init -q

export PLANNER OS_TEST_SOURCE_DIR="$tmp/state" RELEASE_BASE_URL="http://127.0.0.1:$live" RELEASE_PUBLIC_KEY
RELEASE_PUBLIC_KEY=$(cat "$tmp/real.pub")
source_script="$tmp/repo/scripts/os-test-source.sh"

good=$("$source_script" build 0.4.0 good)
expect "a good bundle is the recipe's, checked" "yes no" \
  "$([ -e "$good/checked" ] && echo yes) $(grep -q mixins "$good/recipe.txt" || echo no)"
for fault in no-docker no-start; do
  broken=$("$source_script" build 0.4.1 "$fault")
  expect "$fault goes into the pi5 system only" "[systems.pi5] mixins = [\"$fault\"] layer = \"pi5\"  [systems.vm] layer = \"vm\"" \
    "$(head -6 "$broken/recipe.txt" | paste -sd' ' -)"
  expect "$fault has its recipe" 1 "$(grep -c recipes/fault/steps/00-install.sh "$broken/recipe.txt")"
done
expect "the recipe itself is unchanged" '' "$(find "$tmp/repo/os" -name mixins -o -name out)"

port=$(free_port)
url="http://127.0.0.1:$port"
"$source_script" serve "$good" --url "$url" --port "$port" --withdraw 0.4.0 >"$tmp/out" 2>"$tmp/err" &
pids+=($!)
up "$url/" || { cat "$tmp/err" >&2; exit 1; }
throwaway=$(sed -n 's/^Public key: *//p' "$tmp/out")

# manifest PATH KIND [CHANNEL]
manifest() {
  curl -fsS -o "$tmp/served.json" "$url/$1"
  if "$PLANNER" verify "$throwaway" "${@:2}" <"$tmp/served.json" >/dev/null; then ok "$1 verifies with the throwaway key"; else fail "$1 does not verify"; fi
  if "$PLANNER" verify "$RELEASE_PUBLIC_KEY" "${@:2}" <"$tmp/served.json" >/dev/null 2>&1; then
    fail "$1 verifies with the real key"
  else
    ok "$1 does not verify with the real key"
  fi
}
manifest releases/canary.json release
expect "the Release manifest is the live one" "$(jq -c .manifest "$tmp/live/canary.json")" "$(jq -c .manifest "$tmp/served.json")"
expect "a channel without a Release has none here" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$url/releases/stable.json")"
manifest releases/os/stable.json os stable
manifest releases/os/canary.json os canary
expect "the version can be withdrawn" '["0.4.0"]' "$(jq -c .manifest.withdrawn "$tmp/served.json")"
curl -fsS -o "$tmp/bundle" "$(jq -r .manifest.boards.pi5.bundle.url "$tmp/served.json")"
expect "the bundle has the manifest's hash" "$(jq -r .manifest.boards.pi5.bundle.sha256 "$tmp/served.json")" "$(sha256 "$tmp/bundle")"
expect "the manifest has the hash that the System slot wants" "$(printf 'sha512-256:%064d' 7)" \
  "$(jq -r .manifest.boards.pi5.bundle.slotHash "$tmp/served.json")"
expect "the key can't be downloaded" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$url/key")"

exit "$failed"
