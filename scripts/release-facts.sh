#!/usr/bin/env bash
# Prints the publisher's release request: what was asked for, and the Git, tag,
# and channel facts the planner decides from. It decides nothing itself. PLANNER,
# the publish-release binary, verifies each manifest before it is used.
#
# Needs the tags fetched, gh, jq, and curl. Reads PLANNER, SOURCE, BRANCH, COMMIT,
# NIGHTLY, RESUMING, MINOR_BUMP, ADVANCE_VERSION, CANDIDATE, and HOTFIX from the
# environment.
#
# Usage: release-facts.sh <work-directory>

set -euo pipefail

work="$1"
mkdir -p "$work"

# platform_tree: the trees a Home installs, including everything the
# nemu-matter image is built from.
# shellcheck source=scripts/platform-paths.sh
source "$(dirname "${BASH_SOURCE[0]}")/platform-paths.sh"
# shellcheck source=scripts/release-public-key.sh
source "$(dirname "${BASH_SOURCE[0]}")/release-public-key.sh"

# The Platform version a channel serves, or null when it serves none.
channel_version() {
  local file="$work/$1.json" status
  status=$(curl -sSL --retry 3 -o "$file" -w '%{http_code}' -H 'Cache-Control: no-cache' \
    "${RELEASE_BASE_URL:-https://get.nemu.sh/releases}/$1.json?v=${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-0}-$RANDOM")
  case "$status" in
    200)
      if ! "$PLANNER" verify "$RELEASE_PUBLIC_KEY" <"$file" >"$file.verified"; then
        echo "the $1 channel's manifest was refused" >&2
        return 1
      fi
      jq -e .platformVersion "$file.verified"
      ;;
    404) echo null ;;
    *)
      echo "could not read the $1 channel manifest: HTTP $status" >&2
      return 1
      ;;
  esac
}

version_tag='^v0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-canary\.[1-9][0-9]*)?$'
tags=$(git tag -l 'v0.*')
: > "$work/cuts.jsonl"
earlier=()
while IFS= read -r tag; do
  [[ "$tag" =~ $version_tag ]] || continue
  cut_commit=$(git rev-parse "refs/tags/${tag}^{commit}")
  # Only a plain Release can be a Hotfix Release, and only its signed manifest
  # says so.
  hotfix="false"
  if [[ "$tag" != *-* ]]; then
    if ! gh release download "$tag" --pattern release-manifest.json --dir "$work/$tag" --clobber; then
      echo "Platform version ${tag} has no signed manifest" >&2
      exit 1
    fi
    if ! "$PLANNER" verify "$RELEASE_PUBLIC_KEY" "${tag#v}" \
      <"$work/$tag/release-manifest.json" >"$work/$tag/verified.json"; then
      echo "Platform version ${tag}'s manifest was refused" >&2
      exit 1
    fi
    hotfix=$(jq '.hotfix // false' "$work/$tag/verified.json")
  fi
  contains="false"
  if git merge-base --is-ancestor "$COMMIT" "$cut_commit"; then
    contains="true"
  else
    earlier+=("^$cut_commit")
  fi
  tree=$(platform_tree "$cut_commit")
  jq -cn \
    --arg version "${tag#v}" --arg commit "$cut_commit" --arg tree "$tree" \
    --argjson hotfix "$hotfix" --argjson contains "$contains" \
    '{platformVersion: $version, commit: $commit, platformTree: $tree,
      hotfix: $hotfix, containsRequest: $contains}' >> "$work/cuts.jsonl"
done <<<"$tags"

# Any commit merged since the earlier Releases may ask for a minor bump. A
# Release of COMMIT itself isn't earlier, so a retry reads the same commits.
minor="${MINOR_BUMP:-false}"
if [ "$SOURCE" = "canary" ]; then
  messages=$(git log --first-parent --format=%B "$COMMIT" ${earlier[@]+"${earlier[@]}"})
  if grep -Eq '^Bump-Platform-Minor: true$' <<<"$messages"; then
    minor="true"
  fi
fi

canary=$(channel_version canary)
stable=$(channel_version stable)
tree=$(platform_tree "$COMMIT")

jq -n \
  --arg source "$SOURCE" --arg branch "$BRANCH" --arg commit "$COMMIT" --arg tree "$tree" \
  --argjson nightly "${NIGHTLY:-false}" --argjson resuming "${RESUMING:-false}" --argjson minor "$minor" \
  --argjson advance "${ADVANCE_VERSION:-false}" --arg candidate "${CANDIDATE:-}" \
  --argjson hotfix "${HOTFIX:-false}" --argjson canary "$canary" --argjson stable "$stable" \
  --slurpfile cuts "$work/cuts.jsonl" \
  '{source: $source, branch: $branch, commit: $commit, platformTree: $tree, nightly: $nightly,
    resuming: $resuming,
    minorBump: $minor, advanceVersion: $advance, candidate: $candidate, hotfix: $hotfix,
    cutReleases: $cuts, channels: {canary: $canary, stable: $stable}}'
