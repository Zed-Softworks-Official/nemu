#!/usr/bin/env bash
# Prints the facts the OS release planner decides from: what was asked for, the
# commit and its image recipe, every OS version cut so far, and what each
# Release channel serves. It decides nothing itself. PLANNER verifies each
# manifest, for the tag or the channel it was read from, before it is used.
#
# A withdrawal must work while a tag without a manifest is there, so it passes
# over such a tag. Every other action stops at one.
#
# Needs the tags fetched, gh, jq and curl. Reads PLANNER, ACTION, OS_VERSION,
# MIN_PLATFORM_VERSION, DRY_RUN, BRANCH, COMMIT and GITHUB_REPOSITORY from the
# environment. With STORED_CHANNELS, the channels' manifests come from that
# directory instead of get.nemu.sh.
#
# Usage: os-release-facts.sh WORK_DIRECTORY

set -euo pipefail

work="$1"
mkdir -p "$work"

# shellcheck source=scripts/os-recipe.sh
source "$(dirname "${BASH_SOURCE[0]}")/os-recipe.sh"
# shellcheck source=scripts/release-public-key.sh
source "$(dirname "${BASH_SOURCE[0]}")/release-public-key.sh"

# The manifest a channel serves, or null when it serves none.
channel_manifest() {
  local file="$work/$1.json" status
  if [ -z "${STORED_CHANNELS:-}" ]; then
    status=$(curl -sSL --retry 3 -o "$file" -w '%{http_code}' -H 'Cache-Control: no-cache' \
      "${RELEASE_BASE_URL:-https://get.nemu.sh/releases}/os/$1.json?v=${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-0}-$RANDOM")
  elif [ -f "$STORED_CHANNELS/$1.json" ]; then
    file="$STORED_CHANNELS/$1.json" status=200
  else
    status=404
  fi
  case "$status" in
    200)
      "$PLANNER" verify "$RELEASE_PUBLIC_KEY" os "$1" <"$file" || {
        echo "the $1 channel's manifest was refused" >&2
        return 1
      }
      ;;
    404) echo null ;;
    *)
      echo "could not read the $1 OS manifest: HTTP $status" >&2
      return 1
      ;;
  esac
}

# has_manifest TAG: prints true or false, and fails when GitHub doesn't answer.
# It reads the whole list, because GitHub also answers a request for one release
# with 404 when the token may not read it.
has_manifest() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" >"$work/releases.json" || return 1
  jq -s --arg tag "$1" \
    'flatten | any(.tag_name == $tag and any(.assets[]; .name == "os-manifest.json"))' "$work/releases.json"
}

version_tag='^os-v0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
tags=$(git tag -l 'os-v0.*')
: >"$work/cuts.jsonl"
while IFS= read -r tag; do
  [[ "$tag" =~ $version_tag ]] || continue
  if ! gh release download "$tag" --pattern os-manifest.json --dir "$work/$tag" --clobber; then
    if ! published=$(has_manifest "$tag"); then
      echo "could not read the releases on GitHub, so ${tag} may have an OS manifest" >&2
      exit 1
    fi
    if [ "$published" = true ]; then
      echo "could not download the OS manifest of ${tag}" >&2
      exit 1
    fi
    if [ "$ACTION" = withdraw ]; then
      echo "${tag} has no signed OS manifest, so this withdrawal passes over it" >&2
      continue
    fi
    echo "${tag} has no signed OS manifest" >&2
    exit 1
  fi
  if ! "$PLANNER" verify "$RELEASE_PUBLIC_KEY" os-cut "${tag#os-v}" \
    <"$work/$tag/os-manifest.json" >"$work/$tag/verified.json"; then
    echo "${tag}'s manifest was refused" >&2
    exit 1
  fi
  cut_commit=$(git rev-parse "refs/tags/${tag}^{commit}")
  contains=false
  if git merge-base --is-ancestor "$COMMIT" "$cut_commit"; then
    contains=true
  fi
  jq -c \
    --arg tag "$tag" --arg commit "$cut_commit" --arg tree "$(os_recipe_tree "$cut_commit")" \
    --argjson contains "$contains" \
    '{tag: $tag, commit: $commit, recipeTree: $tree, containsCommit: $contains,
      manifest: .}' "$work/$tag/verified.json" >>"$work/cuts.jsonl"
done <<<"$tags"

channel_manifest canary >"$work/serves-canary.json"
channel_manifest stable >"$work/serves-stable.json"

jq -n \
  --arg action "$ACTION" --arg version "${OS_VERSION:-}" --arg minimum "${MIN_PLATFORM_VERSION:-}" \
  --arg branch "$BRANCH" --arg commit "$COMMIT" --arg tree "$(os_recipe_tree "$COMMIT")" \
  --argjson dryRun "${DRY_RUN:-false}" --argjson issuedAt "$(date +%s)" --slurpfile cuts "$work/cuts.jsonl" \
  --slurpfile canary "$work/serves-canary.json" --slurpfile stable "$work/serves-stable.json" \
  '{inputs: {action: $action, osVersion: $version, minPlatformVersion: $minimum},
    branch: $branch, commit: $commit, recipeTree: $tree, dryRun: $dryRun, issuedAt: $issuedAt, cuts: $cuts,
    channels: {canary: $canary[0], stable: $stable[0]}}'
