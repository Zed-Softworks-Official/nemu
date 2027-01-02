#!/usr/bin/env bash
# Runs the steps of .github/workflows/publish-os-release.yml.
#
#   decide WORK    ask the planner what this request does; print its decision
#   rehearse WORK  sign the manifests with a key made for this run, and write
#                  nothing outside WORK
#   publish WORK   create the GitHub release, move the channels, open the sync PR
#
# The planner makes every decision and signs, so this only carries them out.
#
# All of them read what scripts/os-release-facts.sh reads, and PLANNER, the
# publish-os-release binary. rehearse and publish also read EXPECTED_VERSION and
# EXPECTED_COMMIT from the first decision, and BUILD_DIR, the built files.
# publish needs NEMU_RELEASE_SIGNING_KEY, BLOB_READ_WRITE_TOKEN and
# CHANNEL_PUBLISHER, the scripts/channel-publisher directory with its packages.
# A test shortens each wait with WAIT_SECONDS.

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/os-recipe.sh
source "$here/os-recipe.sh"
# shellcheck source=scripts/release-public-key.sh
source "$here/release-public-key.sh"

command="${1:-}" work="${2:-}"
[ -n "$work" ] || {
  echo "usage: publish-os-release.sh decide|rehearse|publish WORK" >&2
  exit 2
}
mkdir -p "$work"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

decide() {
  "$here/os-release-facts.sh" "$work/facts" >"$work/facts.json"
  "$PLANNER" decide <"$work/facts.json" >"$work/decision.json"
}

# plan SIGNING_KEY [PUBLIC_KEY]: without PUBLIC_KEY, the signing key's own.
plan() {
  local builds='[]' public_key
  decide
  if [ "$(jq -r .action "$work/decision.json")" = build ]; then
    builds=$(jq -n --arg dir "$BUILD_DIR" --arg identity "$OS_IDENTITY" --arg bundle "$OS_BUNDLE" \
      --arg bundleHash "$OS_BUNDLE_HASH" --arg image "$OS_IMAGE" \
      '[{$identity, $bundle, $bundleHash, $image} | map_values("\($dir)/\(.)")]')
  fi
  jq -n --slurpfile facts "$work/facts.json" --argjson builds "$builds" \
    --arg version "$EXPECTED_VERSION" --arg commit "$EXPECTED_COMMIT" \
    --arg url "${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/releases/download/os-v$EXPECTED_VERSION" \
    '{facts: $facts[0], expectedVersion: $version, expectedCommit: $commit, filesUrl: $url,
      builds: $builds}' |
    NEMU_RELEASE_SIGNING_KEY="$1" "$PLANNER" plan >"$work/plan.json"
  public_key="${2:-$(jq -r .publicKey "$work/plan.json")}"
  rm -f "$work"/os-*.json
  local channel
  for channel in $(jq -r '.channelManifests | keys[]' "$work/plan.json"); do
    jq -r --arg channel "$channel" '.channelManifests[$channel]' "$work/plan.json" |
      base64 -d >"$work/os-$channel.json"
    "$PLANNER" verify "$public_key" os "$channel" <"$work/os-$channel.json" >/dev/null
  done
  if [ "$(jq -r .action "$work/plan.json")" = build ]; then
    jq -r .releaseManifest "$work/plan.json" | base64 -d >"$work/os-manifest.json"
    "$PLANNER" verify "$public_key" os-cut "$EXPECTED_VERSION" <"$work/os-manifest.json" >/dev/null
  fi
}

report() {
  {
    echo "### OS version $EXPECTED_VERSION: $1"
    echo
    jq -r '
      if .action == "finish" then "This commit was already cut as \(.osVersion). Nothing was built." else empty end,
      (.osVersion as $version | .action as $action | .channels[] |
        if $action == "withdraw" and .from == $version then
          if .to == $version then
            "\(.channel) was serving \($version) and has no older OS version to go back to. It lists it as withdrawn, so no Home installs it."
          else "\(.channel) was serving \($version). It serves \(.to) instead." end
        elif .from == .to then "\(.channel) still serves \(.to)."
        else "\(.channel) moves from \(.from // "nothing") to \(.to)." end | "- " + .),
      if .action == "withdraw" then
        ["canary", "stable"] - [.channels[].channel] | .[] | "- \(.) serves no OS version."
      else empty end,
      if .channels == [] then "No channel moves: the channel already offered a later OS version." else empty end
    ' "$work/plan.json"
    if [ -s "$work/os-manifest.json" ]; then
      echo
      echo "| File | Bytes | SHA-256 |"
      echo "|---|---|---|"
      jq -r '.manifest.boards[] | .bundle, .image | "| \(.url | split("/")[-1]) | \(.size) | \(.sha256) |"' \
        "$work/os-manifest.json"
    fi
  } >>"$summary"
}

# "id commit" of every draft release of a tag. Without its tag, a draft that an
# interrupted run left behind is not an OS release.
drafts() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" >"$work/releases.json"
  jq -r --arg tag "$1" \
    '.[] | select(.draft and .tag_name == $tag) | "\(.id) \(.target_commitish)"' "$work/releases.json"
}

create_release() {
  local tag="os-v$EXPECTED_VERSION" id commit attempt
  local assets=("$BUILD_DIR/$OS_IMAGE" "$BUILD_DIR/$OS_BUNDLE" "$BUILD_DIR/$OS_PACKAGES" "$work/os-manifest.json")
  drafts "$tag" >"$work/drafts.txt"
  while read -r id _; do
    gh api --method DELETE "repos/$GITHUB_REPOSITORY/releases/$id" </dev/null
  done <"$work/drafts.txt"
  {
    echo "NemuOS $EXPECTED_VERSION for the Raspberry Pi 5."
    echo
    echo "Image recipe \`$(jq -r .manifest.build "$work/os-manifest.json")\`."
  } >"$work/notes.md"
  gh release create "$tag" "${assets[@]}" --draft --prerelease=false --latest=false \
    --target "$EXPECTED_COMMIT" --title "NemuOS $EXPECTED_VERSION" --notes-file "$work/notes.md"

  # Publish only a lone draft of this commit. The list may lag.
  for attempt in 1 2 3 4 5; do
    drafts "$tag" >"$work/drafts.txt"
    read -r id commit <"$work/drafts.txt" || true
    if [ "$(wc -l <"$work/drafts.txt")" -eq 1 ] && [ "$commit" = "$EXPECTED_COMMIT" ]; then
      break
    fi
    if [ "$attempt" = 5 ]; then
      echo "the draft of $tag does not target $EXPECTED_COMMIT:" >&2
      cat "$work/drafts.txt" >&2
      exit 1
    fi
    sleep 2
  done
  # A published release can't be corrected.
  sha256 "${assets[@]}" | sed -E 's|^([0-9a-f]+) .*/|sha256:\1 |' | sort >"$work/sent.txt"
  gh api "repos/$GITHUB_REPOSITORY/releases/$id" --jq '.assets[] | "\(.digest) \(.name)"' |
    sort >"$work/uploaded.txt"
  if ! diff "$work/sent.txt" "$work/uploaded.txt" >&2; then
    echo "the files on the draft of $tag are not the ones that were built" >&2
    exit 1
  fi
  gh release edit "$tag" --draft=false --prerelease=false --latest=false

  for attempt in 1 2 3 4 5; do
    if git fetch --force origin "refs/tags/$tag:refs/tags/$tag"; then
      break
    fi
    if [ "$attempt" = 5 ]; then
      echo "publishing $tag did not create its tag" >&2
      exit 1
    fi
    sleep 2
  done
  if [ "$(git rev-parse "refs/tags/$tag^{commit}")" != "$EXPECTED_COMMIT" ]; then
    echo "$tag points at another commit" >&2
    exit 1
  fi
}

# within SECONDS COMMAND...: repeats COMMAND until it succeeds or the time is up.
within() {
  deadline=$((SECONDS + $1))
  shift
  until "$@"; do
    [ $((deadline - SECONDS)) -gt 5 ] || return 1
    sleep 5
  done
}
time_left() { echo $((deadline > SECONDS ? deadline - SECONDS : 1)); }

# serves URL FILE: whether URL has what FILE has, and nothing if there is no FILE.
serves() {
  local status
  status=$(curl -sSL --max-time "$(time_left)" -H 'Cache-Control: no-cache' \
    -o "$work/published.json" -w '%{http_code}' "$1") || return 1
  if [ -f "$2" ]; then
    [ "$status" = 200 ] && cmp "$2" "$work/published.json"
  else
    [ "$status" = 404 ]
  fi
}

public_url() { echo "${RELEASE_BASE_URL:-https://get.nemu.sh/releases}/os/$1.json"; }

serves_what_is_stored() {
  rm -f "$STORED_CHANNELS/$1.json"
  node "$CHANNEL_PUBLISHER/read-channel-manifest.mjs" "os/$1" "$STORED_CHANNELS/$1.json" "$(time_left)" &&
    serves "$(public_url "$1")" "$STORED_CHANNELS/$1.json"
}

# Reads what the Blob store holds, to plan from. get.nemu.sh may still answer
# with an earlier manifest from its cache.
read_stored_channels() {
  local channel seconds="${WAIT_SECONDS:-120}"
  export STORED_CHANNELS="$work/stored"
  mkdir -p "$STORED_CHANNELS"
  for channel in canary stable; do
    within "$seconds" serves_what_is_stored "$channel" || {
      echo "$(public_url "$channel") is not what the Blob store holds, after $seconds seconds. Nothing was changed. If a run published just now, wait a few minutes and re-run this one" >&2
      exit 1
    }
  done
}

# wait_until_served FILE URL SECONDS
wait_until_served() {
  local seconds="${WAIT_SECONDS:-$3}"
  within "$seconds" serves "$2" "$1" || {
    echo "$2 is not what was published after $seconds seconds" >&2
    exit 1
  }
}

# Canary takes changes through pull requests only. A retry leaves a merged or
# closed one alone.
open_sync_pr() {
  local branch="$1" existing
  existing=$(gh pr list --state all --base canary --head "$branch" --json number --jq length) || return 1
  if [ "$existing" != 0 ]; then
    return 0
  fi
  git push origin "$EXPECTED_COMMIT:refs/heads/$branch" || return 1
  gh pr create --base canary --head "$branch" \
    --title "chore(os): sync urgent OS version $EXPECTED_VERSION back to canary" \
    --body "OS version $EXPECTED_VERSION was built on master and is on Stable. Merge this so that the next cut for Canary has its fix.

No ticket: sync of a published OS release"
}

sync_to_canary() {
  local branch="sync/os-$EXPECTED_VERSION-to-canary" compare
  git fetch origin canary
  if git merge-base --is-ancestor "$EXPECTED_COMMIT" origin/canary; then
    return
  fi
  if open_sync_pr "$branch"; then
    return
  fi
  # Stable is published by now, so this is a warning and not a failure.
  compare="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/compare/canary...$branch?expand=1"
  echo "::warning title=Sync PR not opened::OS version $EXPECTED_VERSION is published, but its pull request into canary was not opened. Open it at $compare"
  {
    echo
    echo "**Open the sync pull request by hand**, [from \`$branch\`]($compare). If that branch does not exist, push it first:"
    echo
    echo "    git push origin $EXPECTED_COMMIT:refs/heads/$branch"
  } >>"$summary"
}

case "$command" in
  decide)
    decide
    cat "$work/decision.json"
    ;;
  rehearse)
    plan "$(head -c 32 /dev/urandom | base64)"
    report "dry run, nothing published"
    ;;
  publish)
    if [ "${DRY_RUN:-false}" != false ]; then
      echo "a dry run does not publish" >&2
      exit 1
    fi
    signing_key="${NEMU_RELEASE_SIGNING_KEY:-}"
    unset NEMU_RELEASE_SIGNING_KEY
    # Before any tag moves, so that a missing secret can't leave a release
    # ahead of its channel.
    if [ -z "$signing_key" ]; then
      echo "NEMU_RELEASE_SIGNING_KEY is not set" >&2
      exit 1
    fi
    if [ -z "${BLOB_READ_WRITE_TOKEN:-}" ]; then
      echo "NEMU_RELEASE_CHANNELS_BLOB_TOKEN is not set" >&2
      exit 1
    fi
    git fetch origin --tags --force
    read_stored_channels
    plan "$signing_key" "$RELEASE_PUBLIC_KEY"
    unset signing_key
    if [ "$(jq -r .action "$work/plan.json")" = build ]; then
      create_release
    fi
    channels=$(jq -r '.channels[].channel' "$work/plan.json")
    for channel in $channels; do
      node "$CHANNEL_PUBLISHER/publish-channel-manifest.mjs" "os/$channel" "$work/os-$channel.json" >"$work/$channel.url"
    done
    for channel in $channels; do
      wait_until_served "$work/os-$channel.json" "$(cat "$work/$channel.url")" 60
      wait_until_served "$work/os-$channel.json" "$(public_url "$channel")" 120
    done
    report "$(jq -r .action "$work/plan.json")"
    if [ "$(jq -r .mergeBackToCanary "$work/plan.json")" = true ]; then
      sync_to_canary
    fi
    ;;
  *)
    echo "unknown command: $command" >&2
    exit 2
    ;;
esac
