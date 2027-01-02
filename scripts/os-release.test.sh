#!/usr/bin/env bash
# Runs scripts/publish-os-release.sh through whole cuts, promotions, urgent fixes
# and withdrawals in a scratch repository, with stand-ins for the image recipe,
# gh, the Blob store, get.nemu.sh and the clock. Also checks what
# scripts/release-facts.sh accepts. Nothing leaves this computer.
#
# Usage: PLANNER=<publish-os-release binary> scripts/os-release.test.sh
# The publish-release binary must be beside it.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLANNER="$(cd "$(dirname "${PLANNER:?}")" && pwd)/$(basename "$PLANNER")"
# shellcheck source=scripts/os-recipe.sh
source "$here/os-recipe.sh"

tmp=$(mktemp -d)
server=''
trap '[ -z "$server" ] || kill "$server"; rm -rf "$tmp"' EXIT
export FAKE="$tmp/fake" PLANNER
mkdir -p "$FAKE/github" "$FAKE/blob/releases/os" "$FAKE/public/releases/os" "$tmp/bin"
: >"$FAKE/writes"

failed=0
fail() { echo "not ok - $*" >&2; failed=1; }
ok() { echo "ok - $*"; }
# expect WHAT WANTED GOT
expect() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: wanted '$2', got '$3'"; fi; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
args="$*"
releases() {
  for dir in "$FAKE"/github/*/; do
    [ -d "$dir" ] || continue
    (cd "$dir/assets" && for file in *; do
      jq -cn --arg name "$file" --arg digest "sha256:$( (sha256sum "$file" 2>/dev/null || shasum -a 256 "$file") | cut -d' ' -f1)" '$ARGS.named'
    done) | jq -s --arg tag "$(cat "$dir/tag")" --arg commit "$(cat "$dir/commit")" --arg id "$(basename "$dir")" \
      --argjson draft "$(cat "$dir/draft")" \
      '{id: $id, tag_name: $tag, target_commitish: $commit, draft: $draft, assets: .}'
  done | jq -s .
}
of_tag() {
  local file
  file=$(grep -lxF "$1" "$FAKE"/github/*/tag) && dirname "$file"
}
case "$args" in
  "release download "*)
    [ "${FAIL_AT:-}" != download ] && [ "${FAIL_AT:-}" != github ] || { echo "no answer from GitHub" >&2; exit 1; }
    of_tag "$3" >/dev/null || { echo "release not found" >&2; exit 1; }
    mkdir -p "$7"
    cp "$(of_tag "$3")/assets/$5" "$7/"
    ;;
  "release create "*)
    tag=$3 id=$(date +%s)$RANDOM
    dir="$FAKE/github/$id"
    mkdir -p "$dir/assets"
    echo "$tag" >"$dir/tag"
    echo true >"$dir/draft"
    shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --target) echo "$2" >"$dir/commit"; shift 2 ;;
        --title | --notes-file) shift 2 ;;
        --*) shift ;;
        *) cp "$1" "$dir/assets/"; shift ;;
      esac
    done
    echo "draft $tag" >>"$FAKE/writes"
    ;;
  "release edit "*)
    [ "${FAIL_AT:-}" != edit ] || exit 1
    dir=$(of_tag "$3")
    echo false >"$dir/draft"
    git --git-dir="$FAKE/origin.git" tag "$3" "$(cat "$dir/commit")"
    echo "release $3" >>"$FAKE/writes"
    ;;
  "api --paginate "*)
    [ "${FAIL_AT:-}" != github ] || { echo "no answer from GitHub" >&2; exit 1; }
    releases
    ;;
  "api --method DELETE "*) rm -r "$FAKE/github/${4##*/}" ;;
  "api repos/"*) releases | jq ".[] | select(.id == \"${2##*/}\")" | jq -r "$4" ;;
  "pr list "*) grep -cxF "pr $8" "$FAKE/writes" || true ;;
  "pr create "*)
    [ "${FAIL_AT:-}" != pr ] || exit 1
    echo "pr $6" >>"$FAKE/writes"
    ;;
  *) echo "unexpected: gh $args" >&2; exit 1 ;;
esac
GH
# Each reading of the clock is a second later than the one before.
echo 1000 >"$FAKE/clock"
cat >"$tmp/bin/date" <<'DATE'
#!/usr/bin/env bash
[ "$*" = +%s ] || exec /bin/date "$@"
echo $(($(cat "$FAKE/clock") + 1)) >"$FAKE/clock"
cat "$FAKE/clock"
DATE
# A public address whose cache expires during a wait.
cat >"$tmp/bin/sleep" <<'SLEEP'
#!/bin/sh
[ -z "${CACHE_EXPIRES:-}" ] || cp "$FAKE"/blob/releases/os/*.json "$FAKE/public/releases/os/"
SLEEP
chmod +x "$tmp"/bin/*
mkdir "$tmp/publisher"
cat >"$tmp/publisher/publish-channel-manifest.mjs" <<'JS'
import { appendFileSync, copyFileSync, writeFileSync } from 'node:fs'
const [name, file] = process.argv.slice(2)
const { FAIL_AT, FAKE, BLOB_URL } = process.env
if (FAIL_AT === 'channel') process.exit(1)
copyFileSync(file, `${FAKE}/blob/releases/${name}.json`)
if (FAIL_AT !== 'public') copyFileSync(file, `${FAKE}/public/releases/${name}.json`)
if (FAIL_AT === 'stall') writeFileSync(`${FAKE}/stalled`, '')
appendFileSync(`${FAKE}/writes`, `channel ${name}\n`)
console.log(`${BLOB_URL}/${name}.json`)
JS
cat >"$tmp/publisher/read-channel-manifest.mjs" <<'JS'
import { copyFileSync, existsSync } from 'node:fs'
const [name, file] = process.argv.slice(2)
const stored = `${process.env.FAKE}/blob/releases/${name}.json`
if (existsSync(stored)) copyFileSync(stored, file)
JS
cat >"$tmp/keys.mjs" <<'JS'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
const [command, seed] = process.argv.slice(2)
const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(seed, 'base64'),
])
const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
if (command === 'public') {
    const { x } = createPublicKey(key).export({ format: 'jwk' })
    console.log(Buffer.from(x, 'base64url').toString('base64'))
} else {
    const manifest = readFileSync(0, 'utf8').trim()
    const signature = sign(null, Buffer.from(manifest), key).toString('base64')
    console.log(`{"manifest":${manifest},"signature":"${signature}"}`)
}
JS

port=$(python3 -c 'import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])')
cat >"$tmp/serve.py" <<'PY'
import functools, http.server, os, sys, time
port, root = int(sys.argv[1]), sys.argv[2]
class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        end = time.monotonic() + 8
        while self.path.startswith("/public/") and os.path.exists(root + "/stalled") and time.monotonic() < end:
            time.sleep(0.1)
        super().do_GET()
http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=root)).serve_forever()
PY
python3 "$tmp/serve.py" "$port" "$FAKE" >/dev/null 2>&1 &
server=$!
curl -s --retry 30 --retry-delay 1 --retry-connrefused -o /dev/null "http://127.0.0.1:$port/"

export PATH="$tmp/bin:$PATH" RELEASE_BASE_URL="http://127.0.0.1:$port/public/releases"
export BLOB_URL="http://127.0.0.1:$port/blob/releases"
export GITHUB_REPOSITORY=example/nemu CHANNEL_PUBLISHER="$tmp/publisher" BLOB_READ_WRITE_TOKEN=token
export WAIT_SECONDS=2
export GIT_CONFIG_GLOBAL="$tmp/gitconfig"
git config --global user.name test
git config --global user.email test@example.invalid
git config --global init.defaultBranch canary
git config --global advice.detachedHead false
key=$(head -c 32 /dev/urandom | base64)
other_key=$(head -c 32 /dev/urandom | base64)
RELEASE_PUBLIC_KEY=$(node "$tmp/keys.mjs" public "$key")
export RELEASE_PUBLIC_KEY

git init -q --bare "$FAKE/origin.git"
git clone -q "$FAKE/origin.git" "$tmp/repo" 2>/dev/null
cd "$tmp/repo"
mkdir "$OS_RECIPE"
cat >"$OS_RECIPE/build.sh" <<'BUILD'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out="out/$1"
mkdir -p "$out"
printf '{"osVersion":"%s","board":"%s","build":"%s"}' "$3" "$1" "$5" >"$out/release.json"
for kind in img.xz rugixb packages.tsv; do echo "$kind of $3 from $(cat input)" >"$out/nemu-os-$1.$kind"; done
printf 'sha512-256:%064d\n' "$(cksum <"$out/nemu-os-$1.rugixb" | cut -d' ' -f1)" >"$out/nemu-os-$1.rugixb-hash"
BUILD
printf '#!/bin/sh\n' >"$OS_RECIPE/check.sh"
chmod +x "$OS_RECIPE"/*.sh
echo /out/ >"$OS_RECIPE/.gitignore"
# commit INPUT: changes the recipe and pushes the branch.
commit() {
  echo "$1" >"$OS_RECIPE/input"
  git add -A
  git commit -q -m "$1"
  git push -q origin HEAD
}

# run ACTION [OS_VERSION]: what the workflow does, on the checked-out commit.
run() { prepare "$@" && carry_out; }
prepare() {
  export ACTION=$1 OS_VERSION=${2:-} MIN_PLATFORM_VERSION='' COMMIT BRANCH
  export DRY_RUN=${REHEARSE:-false} BUILD_DIR="$tmp/os-build" GITHUB_STEP_SUMMARY="$tmp/summary.md"
  COMMIT=$(git rev-parse HEAD)
  BRANCH=$(git branch --show-current)
  case "$1" in cut | urgent) MIN_PLATFORM_VERSION=0.1.0 ;; esac
  rm -rf "$tmp/work" "$BUILD_DIR"
  : >"$GITHUB_STEP_SUMMARY"
  "$here/publish-os-release.sh" decide "$tmp/work" >"$tmp/decision.json" 2>"$tmp/log" || return 1
  EXPECTED_VERSION=$(jq -r .osVersion "$tmp/decision.json")
  EXPECTED_COMMIT=$(jq -r .commit "$tmp/decision.json")
  export EXPECTED_VERSION EXPECTED_COMMIT
  if [ "$(jq -r .action "$tmp/decision.json")" = build ]; then
    mv "$(build_os "$OS_RECIPE" "$EXPECTED_VERSION" "$(os_recipe_tree "$COMMIT")")" "$BUILD_DIR"
  fi
}
carry_out() {
  if [ "$DRY_RUN" = true ]; then
    "$here/publish-os-release.sh" rehearse "$tmp/work" >"$tmp/log" 2>&1
  else
    NEMU_RELEASE_SIGNING_KEY="$key" "$here/publish-os-release.sh" publish "$tmp/work" >"$tmp/log" 2>&1
  fi || { [ -n "${FAIL_AT:-}" ] || cat "$tmp/log" >&2; return 1; }
}
writes() { paste -sd, "$FAKE/writes"; }
forget() { : >"$FAKE/writes"; }
expire_cache() { cp "$FAKE"/blob/releases/os/*.json "$FAKE/public/releases/os/"; }
served() { jq -r .manifest.osVersion "$FAKE/public/releases/os/$1.json"; }
# signed KEY: signs the manifest on standard input.
signed() { node "$tmp/keys.mjs" sign "$1"; }
# release TAG COMMIT FILE: a published GitHub release with standard input as FILE.
release() {
  local dir="$FAKE/github/by-hand"
  rm -rf "$dir"
  mkdir -p "$dir/assets"
  echo "$1" >"$dir/tag"
  echo "$2" >"$dir/commit"
  echo false >"$dir/draft"
  cat >"$dir/assets/$3"
  git tag -f "$1" "$2" >/dev/null
}
retract() { git tag -d "$1" >/dev/null; rm -r "$FAKE/github/by-hand"; }
differs() {
  echo "$RELEASE_BASE_URL/os/$1.json is not what the Blob store holds, after 2 seconds. Nothing was changed. If a run published just now, wait a few minutes and re-run this one"
}
refused() {
  local what=$1 message=$2
  shift 2
  if run "$@"; then fail "$what was accepted"; else expect "$what is refused" "$message" "$(cat "$tmp/log")"; fi
  expect "and changes nothing" '' "$(writes)"
}

git switch -q -c feature
commit one
REHEARSE=true run cut
expect "a dry run writes no tag, release or channel" '' "$(writes)"
expect "a dry run names the version it would take" 0.1.0 "$(jq -r .manifest.osVersion "$tmp/work/os-manifest.json")"
expect "a dry run reports the sizes" 2 "$(grep -c '^| nemu-os-pi5' "$tmp/summary.md")"
refused "a cut away from canary" "a cut runs on canary, a promotion and an urgent fix on master, and a withdrawal on either" cut
git switch -q -c canary
git push -q origin canary

(key=$other_key FAIL_AT=key run cut) && fail "a key that no Controller pins was accepted"
expect "a key that no Controller pins publishes nothing" "the OS manifest's signature does not verify," "$(cat "$tmp/log"),$(writes)"
FAIL_AT=channel run cut && fail "the interrupted first publication succeeded"
run cut
expect "a first publication interrupted before its channel is finished by a retry" \
  "draft os-v0.1.0,release os-v0.1.0,channel os/canary" "$(writes)"
assets=$(echo "$FAKE"/github/*/assets)
if "$PLANNER" verify "$RELEASE_PUBLIC_KEY" os-cut 0.1.0 <"$assets/os-manifest.json" >/dev/null; then
  ok "the release's manifest verifies"
else
  fail "the release's manifest does not verify"
fi
if "$PLANNER" verify "$RELEASE_PUBLIC_KEY" os canary <"$assets/os-manifest.json" >/dev/null 2>&1; then
  fail "the release's manifest passes for the channel's"
else
  ok "the release's manifest does not pass for the channel's"
fi
expect "the channel offers the release's files" "$(jq -c .manifest.boards "$assets/os-manifest.json")" \
  "$(jq -c .manifest.boards "$FAKE/public/releases/os/canary.json")"
jq -r '.manifest.boards[][] | "\(.sha256)  \(.url | split("/")[-1])"' "$assets/os-manifest.json" >"$tmp/SHA256SUMS"
if [ -s "$tmp/SHA256SUMS" ] && (cd "$assets" && sha256 -c "$tmp/SHA256SUMS" >/dev/null); then
  ok "the release's files have the hashes in the manifest"
else
  fail "the release's files do not have the hashes in the manifest"
fi
expect "the manifest links to the release's files" \
  "https://github.com/example/nemu/releases/download/os-v0.1.0/nemu-os-pi5.rugixb" \
  "$(jq -r .manifest.boards.pi5.bundle.url "$assets/os-manifest.json")"
expect "the manifest has the hash that the System slot wants" \
  "$(printf 'sha512-256:%064d' "$(cksum <"$assets/$OS_BUNDLE" | cut -d' ' -f1)")" \
  "$(jq -r .manifest.boards.pi5.bundle.slotHash "$assets/os-manifest.json")"
expect "the manifest's build is the recipe's tree" "$(git rev-parse HEAD:os)" "$(jq -r .manifest.build "$assets/os-manifest.json")"
if grep -rqF "$key" "$tmp/work" "$tmp/log" "$tmp/summary.md"; then fail "the signing key was written down"; else ok "the signing key is not written down"; fi

forget
run cut
expect "a finished cut takes no second version" "channel os/canary" "$(writes)"
git tag v0.1.0-canary.1
expect "an OS release does not read v0.* tags" 1 "$(jq '.cuts | length' "$tmp/work/facts.json")"
release_facts() {
  SOURCE=canary BRANCH=canary COMMIT=$(git rev-parse HEAD) PLANNER="$(dirname "$PLANNER")/publish-release" \
    "$here/release-facts.sh" "$tmp/release" >"$tmp/release.json" 2>"$tmp/log"
}
release_facts
expect "a Release does not read os-v* tags" 0.1.0-canary.1 "$(jq -r '.cutReleases[].platformVersion' "$tmp/release.json")"

hotfix='{"platformVersion":"0.1.4","hotfix":true}'
signed "$key" <<<"$hotfix" | release v0.1.4 HEAD release-manifest.json
signed "$key" <<<'{"platformVersion":"0.1.3"}' >"$FAKE/public/releases/stable.json"
release_facts || cat "$tmp/log" >&2
expect "a Release reads the manifests that the release key signed" '["0.1.4",true,"0.1.3"]' \
  "$(jq -c '[(.cutReleases[] | select(.hotfix) | .platformVersion, .hotfix), .channels.stable]' "$tmp/release.json")"
release_refuses() {
  if release_facts; then fail "$1 was accepted"; else expect "$1 is refused" "$2" "$(cat "$tmp/log")"; fi
}
signed "$other_key" <<<"$hotfix" | release v0.1.4 HEAD release-manifest.json
release_refuses "a Release manifest that another key signed" \
  "the release signature does not verify"$'\n'"Platform version v0.1.4's manifest was refused"
signed "$key" <<<'{"platformVersion":"0.1.2"}' | release v0.1.4 HEAD release-manifest.json
release_refuses "the Release manifest of another version" \
  "the release manifest is for Platform version 0.1.2"$'\n'"Platform version v0.1.4's manifest was refused"
retract v0.1.4
signed "$other_key" <<<'{"platformVersion":"0.1.3"}' >"$FAKE/public/releases/stable.json"
release_refuses "a Release channel file that another key signed" \
  "the release signature does not verify"$'\n'"the stable channel's manifest was refused"
rm "$FAKE/public/releases/stable.json"

minor_bump() {
  release_facts || { cat "$tmp/log" >&2; return 1; }
  jq .minorBump "$tmp/release.json"
}
git switch -q -c minor
merge() { git commit -q --allow-empty -m "$1"; }
merge 'feat: nothing to bump'
expect "a Release without the trailer is no minor bump" false "$(minor_bump)"
merge $'feat: a new minor\n\nBump-Platform-Minor: true'
merge 'fix: merged after it'
expect "the trailer counts on an earlier merge since the last cut" true "$(minor_bump)"
git tag v0.2.0-canary.1
expect "a retry on the cut commit reads the same trailer" true "$(minor_bump)"
merge 'fix: merged after the cut'
expect "the trailer does not count again after its cut" false "$(minor_bump)"
git tag -d v0.2.0-canary.1 >/dev/null
git switch -q canary
git branch -q -D minor

canary="$FAKE/public/releases/os/canary.json"
cp "$canary" "$tmp/canary.json"
forget
rm "$canary"
FAIL_AT=cache run cut && fail "a manifest that only the store has was ignored"
expect "a manifest that only the store has stops the run" "$(differs canary)," "$(tail -1 "$tmp/log"),$(writes)"
cp "$tmp/canary.json" "$canary"

commit two
forget
FAIL_AT=edit run cut && fail "the interrupted publish succeeded"
FAIL_AT=channel run cut && fail "the interrupted channel move succeeded"
expect "Canary keeps its version while a cut is interrupted" 0.1.0 "$(served canary)"
run cut
expect "a retry finishes the same version" "draft os-v0.1.1,draft os-v0.1.1,release os-v0.1.1,channel os/canary" "$(writes)"
expect "each manifest is issued later than the one before" true \
  "$(jq --slurpfile before "$tmp/canary.json" '.manifest.issuedAt > $before[0].manifest.issuedAt' "$canary")"
expect "a retry leaves one release for each version" 2 "$(find "$FAKE/github" -name draft | wc -l | tr -d ' ')"

forget
tree=$(git rev-parse HEAD:os)
jq -c --arg tree "$tree" '.manifest | .osVersion = "0.1.2" | .build = $tree' "$assets/os-manifest.json" >"$tmp/planted.json"
signed "$other_key" <"$tmp/planted.json" | release os-v0.1.2 HEAD os-manifest.json
refused "an OS release that another key signed" \
  "the OS manifest's signature does not verify"$'\n'"os-v0.1.2's manifest was refused" cut
release os-v0.1.2 HEAD os-manifest.json <"$assets/os-manifest.json"
refused "the OS manifest of another version" \
  "the OS manifest is for OS version 0.1.0"$'\n'"os-v0.1.2's manifest was refused" cut
retract os-v0.1.2

cp "$canary" "$tmp/canary.json"
jq -c '.manifest | .served = []' "$tmp/canary.json" | signed "$other_key" >"$canary"
refused "a channel file that another key signed" \
  "the OS manifest's signature does not verify"$'\n'"the canary channel's manifest was refused" cut
jq -c '.manifest | .channel = "stable"' "$tmp/canary.json" | signed "$key" >"$canary"
refused "the manifest of another channel" \
  "the OS manifest is for the stable channel"$'\n'"the canary channel's manifest was refused" cut
rm "$canary"
refused "a missing Canary manifest after an earlier cut" \
  "canary serves no OS manifest, but OS version 0.1.0 was cut for it; if that cut was interrupted, re-run it first, and otherwise restore releases/os/canary.json" cut
cp "$tmp/canary.json" "$canary"

git switch -q -c master
git push -q origin master
forget
refused "a promotion of a version that was never cut" "OS version 0.1.9 was never cut" promote 0.1.9
refused "a promotion when master's recipe differs" "the image recipe on master is not the one OS version 0.1.0 was built from" promote 0.1.0
REHEARSE=true run withdraw 0.1.1
expect "a withdrawal names a channel that serves nothing" "- stable serves no OS version." "$(grep '^- stable' "$tmp/summary.md")"
run promote 0.1.1
expect "a promotion moves Stable and builds nothing" "channel os/stable" "$(writes)"
expect "a promotion keeps the candidate's files" \
  "$(jq -c '.manifest | [.osVersion, .build, .boards]' "$FAKE/public/releases/os/canary.json")" \
  "$(jq -c '.manifest | [.osVersion, .build, .boards]' "$FAKE/public/releases/os/stable.json")"

stable="$FAKE/public/releases/os/stable.json"
rm "$stable"
forget
FAIL_AT=cache run withdraw 0.1.1 && fail "a withdrawal passed over Stable"
expect "a withdrawal does not pass over a Stable that only the store has" "$(differs stable)," "$(tail -1 "$tmp/log"),$(writes)"
expire_cache

commit fix
forget
run urgent
expect "an urgent fix moves Stable and opens the sync pull request" \
  "draft os-v0.1.2,release os-v0.1.2,channel os/stable,pr sync/os-0.1.2-to-canary" "$(writes)"
expect "an urgent fix leaves Canary alone" 0.1.1 "$(served canary)"
expect "the sync branch carries the fix" "$(git rev-parse HEAD)" "$(git --git-dir="$FAKE/origin.git" rev-parse sync/os-0.1.2-to-canary)"
forget
echo "pr sync/os-0.1.2-to-canary" >"$FAKE/writes"
run urgent
expect "a retried urgent fix opens no second pull request" "pr sync/os-0.1.2-to-canary,channel os/stable" "$(writes)"
forget
FAIL_AT="pr" run urgent
expect "a sync pull request that can't be opened is a warning" 1 "$(grep -c '^::warning title=Sync PR not opened::' "$tmp/log")"
forget
refused "a promotion below Stable" "OS version 0.1.1 is not newer than 0.1.2, which the channel already offered" promote 0.1.1

run withdraw 0.1.2
expect "a withdrawal signs both channels again" "channel os/canary,channel os/stable" "$(writes)"
expect "Stable goes back to what it served before" 0.1.1 "$(served stable)"
expect "both channels list the withdrawn version" '["0.1.2"]["0.1.2"]' \
  "$(jq -c .manifest.withdrawn "$FAKE"/public/releases/os/{canary,stable}.json | tr -d '\n')"
expect "the run says that Stable was serving it" "- stable was serving 0.1.2. It serves 0.1.1 instead." "$(grep '^- stable' "$tmp/summary.md")"

git tag os-v0.1.3
forget
refused "a cut while a tag has no release" "release not found"$'\n'"os-v0.1.3 has no signed OS manifest" cut
refused "a promotion while a tag has no release" "release not found"$'\n'"os-v0.1.3 has no signed OS manifest" promote 0.1.1
passed_over="release not found"$'\n'"os-v0.1.3 has no signed OS manifest, so this withdrawal passes over it"
refused "a withdrawal of the tag without a release" "$passed_over"$'\n'"OS version 0.1.3 was never cut" withdraw 0.1.3
export FAIL_AT=github
refused "a withdrawal while GitHub does not answer" \
  "no answer from GitHub"$'\n'"no answer from GitHub"$'\n'"could not read the releases on GitHub, so os-v0.1.0 may have an OS manifest" withdraw 0.1.2
FAIL_AT=download
refused "a withdrawal whose manifest can't be downloaded" \
  "no answer from GitHub"$'\n'"could not download the OS manifest of os-v0.1.0" withdraw 0.1.2
unset FAIL_AT
run withdraw 0.1.2
expect "a withdrawal passes over a tag without a release" "channel os/canary,channel os/stable" "$(writes)"
expect "and says so" 1 "$(grep -cxF "${passed_over#*$'\n'}" "$tmp/log")"
forget
release os-v0.1.3 HEAD notes.md <<<'by hand'
run withdraw 0.1.2
expect "a withdrawal passes over a release without a manifest" "channel os/canary,channel os/stable" "$(writes)"
signed "$other_key" <"$tmp/planted.json" | release os-v0.1.3 HEAD os-manifest.json
forget
refused "a withdrawal beside a manifest that another key signed" \
  "the OS manifest's signature does not verify"$'\n'"os-v0.1.3's manifest was refused" withdraw 0.1.2
retract os-v0.1.3

git switch -q canary
commit three
FAIL_AT=public run withdraw 0.1.0 && fail "a public address that serves something else was accepted"
expect "a public address that differs from the store fails the run" \
  "$RELEASE_BASE_URL/os/canary.json is not what was published after 2 seconds" "$(tail -1 "$tmp/log")"
forget
FAIL_AT=cache run cut && fail "a cut did not see the withdrawal in the store"
expect "a cut waits until the withdrawal is served" "$(differs canary)," "$(tail -1 "$tmp/log"),$(writes)"
WAIT_SECONDS=60 CACHE_EXPIRES=1 run cut
expect "a cut goes on once the withdrawal is served" '0.1.3 ["0.1.0","0.1.2"]' \
  "$(served canary) $(jq -c .manifest.withdrawn "$canary")"

commit stalled
forget
FAIL_AT=stall run cut && fail "a stalled public address was waited for without a limit"
rm "$FAKE/stalled"
expect "a stalled public address fails the run in time" \
  "$RELEASE_BASE_URL/os/canary.json is not what was published after 2 seconds" "$(tail -1 "$tmp/log")"
run cut
expect "a retry finishes it" "draft os-v0.1.4,release os-v0.1.4,channel os/canary,channel os/canary" "$(writes)"

commit four
prepare cut
forget
cp "$BUILD_DIR/$OS_BUNDLE_HASH" "$tmp/slot-hash"
: >"$BUILD_DIR/$OS_BUNDLE_HASH"
FAIL_AT=slot-hash carry_out && fail "a bundle without its slot hash was published"
expect "a bundle without its slot hash is not published" \
  "$BUILD_DIR/$OS_BUNDLE_HASH: the hash the System slot checks the bundle with is missing or malformed," \
  "$(cat "$tmp/log"),$(writes)"
cp "$tmp/slot-hash" "$BUILD_DIR/$OS_BUNDLE_HASH"
one=("$COMMIT" "$EXPECTED_VERSION") build=$BUILD_DIR
mv "$BUILD_DIR" "$tmp/first-build"
commit five
prepare cut
two=("$COMMIT" "$EXPECTED_VERSION")
expect "two cuts prepared at once expect the same version" "0.1.5 0.1.5" "${one[1]} ${two[1]}"
forget
COMMIT=${one[0]} EXPECTED_COMMIT=${one[0]} BUILD_DIR="$tmp/first-build" carry_out
COMMIT=${two[0]} EXPECTED_COMMIT=${two[0]} BUILD_DIR=$build FAIL_AT=drift carry_out && fail "the second cut was published"
expect "only the first of them is published" \
  "draft os-v0.1.5,release os-v0.1.5,channel os/canary the publish facts changed since the build was decided" \
  "$(writes) $(cat "$tmp/log")"

exit "$failed"
