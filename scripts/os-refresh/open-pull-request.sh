#!/usr/bin/env bash
# Opens the refresh pull request into canary, or updates the open one, and starts
# the image checks on it. It never merges and never publishes.
#
# Usage: scripts/os-refresh/open-pull-request.sh DIR, with what refresh.mjs wrote
#
# Needs GH_TOKEN with contents, pull-requests and actions set to write, and
# GITHUB_REPOSITORY.
set -euo pipefail

dir=${1:?usage: open-pull-request.sh DIR}
branch=refresh/nemu-os
repo="repos/$GITHUB_REPOSITORY"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"

title=$(jq -r .title "$dir/refresh.json")
base=$(jq -r .base "$dir/refresh.json")

# The job that wrote it runs upstream's install scripts, so it could name any
# commit that the pull request would then carry.
refuse_base() {
  echo "::error title=Refresh not opened::The refresh was made from '${base//[[:cntrl:]]/ }', $1. Nothing was written. Run the refresh again."
  exit 1
}
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || refuse_base "which is not a full commit SHA"
relation=$(gh api "$repo/compare/canary...$base" --jq .status) || refuse_base "which GitHub could not compare with canary"
case "$relation" in
  identical | behind) ;;
  *) refuse_base "which is not a commit of canary" ;;
esac

# A pull request from a fork can use the same branch name.
number=$(gh api "$repo/pulls?state=open&base=canary&head=${GITHUB_REPOSITORY%%/*}:$branch" --jq '.[0].number // empty')

if [ -n "$number" ]; then
  # The branch is made anew below, which would drop a person's commits.
  foreign=$(gh api "$repo/compare/canary...$branch" \
    --jq '[.commits[] | select((.parents | length) < 2 and .author.login != "github-actions[bot]") | .sha] | join(" ")')
  if [ -n "$foreign" ]; then
    echo "::error title=Refresh not updated::Pull request #$number has commits that this workflow didn't make: $foreign. Merge or close it, then run this again."
    exit 1
  fi
fi

# A commit made through the API as the Actions bot is signed, which canary
# requires. Its parent is the commit whose lock was compared, so a lock that has
# changed since then shows up as a conflict.
tree=$(jq -n --arg base "$(gh api "$repo/git/commits/$base" --jq .tree.sha)" --rawfile lock "$dir/lock.json" \
  '{base_tree: $base, tree: [{path: "os/lock.json", mode: "100644", type: "blob", content: $lock}]}' |
  gh api --method POST "$repo/git/trees" --input - --jq .sha)
commit=$(jq -n --arg message "$title" --arg tree "$tree" --arg parent "$base" \
  '{message: $message, tree: $tree, parents: [$parent]}' |
  gh api --method POST "$repo/git/commits" --input - --jq .sha)
if gh api "$repo/git/ref/heads/$branch" --silent 2>/dev/null; then
  gh api --method PATCH "$repo/git/refs/heads/$branch" -f sha="$commit" -F force=true --silent
else
  gh api --method POST "$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$commit" --silent
fi

if [ -n "$number" ]; then
  jq -n --arg title "$title" --rawfile body "$dir/body.md" '{title: $title, body: $body}' |
    gh api --method PATCH "$repo/pulls/$number" --input - --silent
elif ! number=$(jq -n --arg title "$title" --arg head "$branch" --rawfile body "$dir/body.md" \
  '{title: $title, head: $head, base: "canary", body: $body}' |
  gh api --method POST "$repo/pulls" --input - --jq .number); then
  compare="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/compare/canary...$branch?expand=1"
  echo "::error title=Refresh pull request not opened::The branch $branch is ready. Allow Actions to create pull requests in Settings > Actions > General and run this again, or open it at $compare"
  {
    echo "**The refresh pull request was not opened.** Open it by hand [from \`$branch\`]($compare), with \`body.md\` from this run's artifact as its description."
    echo
  } >>"$summary"
  exit 1
fi

# Runs that a pull request from the Actions bot starts wait for approval. This
# one doesn't, and its checks show on the pull request, because they are for the
# same commit.
gh workflow run nemu-os.yml --repo "$GITHUB_REPOSITORY" --ref "$branch"
echo "Refresh pull request: ${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/pull/$number" | tee -a "$summary"
