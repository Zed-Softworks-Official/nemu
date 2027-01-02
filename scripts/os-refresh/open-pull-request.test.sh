#!/usr/bin/env bash
# Runs open-pull-request.sh against a stand-in for GitHub's API. Nothing leaves
# this computer.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export FAKE="$tmp/github" GITHUB_REPOSITORY=example/nemu GITHUB_STEP_SUMMARY="$tmp/summary.md"
mkdir -p "$tmp/bin" "$tmp/refresh"
tip=$(printf '%040d' 1)
export BASE=$tip RELATION=identical

failed=0
expect() {
  if [ "$2" = "$3" ]; then echo "ok - $1"; else echo "not ok - $1: wanted '$2', got '$3'" >&2; failed=1; fi
}

# State: pulls (number, state, title, body) and refs, as files. Every write is
# one line in writes.
cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = workflow ]; then echo "$*" >>"$FAKE/writes"; exit; fi
shift
method=GET path='' jq=. input='' silent='' sha=''
while [ $# -gt 0 ]; do
  case "$1" in
    --method) method=$2; shift 2 ;;
    --jq) jq=$2; shift 2 ;;
    --input) input=$(cat); shift 2 ;;
    --silent) silent=1; shift ;;
    -f | -F) case "$2" in sha=*) sha=${2#sha=} ;; esac; shift 2 ;;
    *) path=$1; shift ;;
  esac
done
answer() { [ -n "$silent" ] || jq -r "$jq"; }
[ "$method" = GET ] || echo "$method $path" >>"$FAKE/writes"
case "$method ${path#repos/example/nemu/}" in
  "GET pulls?state=open&base=canary&head=example:refresh/nemu-os")
    if [ "$(cat "$FAKE/pull/state" 2>/dev/null)" = open ]; then echo '[{"number":7}]'; else echo '[]'; fi | answer ;;
  "GET compare/canary...refresh/nemu-os") answer <"$FAKE/commits" ;;
  "GET compare/canary...$BASE")
    [ -n "${RELATION:-}" ] || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; }
    jq -n --arg status "$RELATION" '{$status}' | answer ;;
  "GET git/commits/$BASE") echo '{"tree":{"sha":"base-tree"}}' | answer ;;
  "POST git/trees") echo "$input" >"$FAKE/tree"; echo '{"sha":"new-tree"}' | answer ;;
  "POST git/commits") echo "$input" >"$FAKE/commit"; echo '{"sha":"new-commit"}' | answer ;;
  "GET git/ref/heads/refresh/nemu-os") [ -e "$FAKE/ref" ] ;;
  "POST git/refs" | "PATCH git/refs/heads/refresh/nemu-os") echo "$sha" >"$FAKE/ref" ;;
  "POST pulls")
    [ -z "${FORBID_PULLS:-}" ] || { echo 'GitHub Actions is not permitted to create or approve pull requests.' >&2; exit 1; }
    mkdir -p "$FAKE/pull"; echo open >"$FAKE/pull/state"; echo "$input" >"$FAKE/pull/json"
    echo '{"number":7}' | answer ;;
  "PATCH pulls/7") echo "$input" >"$FAKE/pull/json" ;;
  *) echo "unexpected: $method $path" >&2; exit 1 ;;
esac
GH
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH"

reset() { rm -rf "$FAKE"; mkdir -p "$FAKE"; echo '{"commits":[]}' >"$FAKE/commits"; : >"$FAKE/writes"; : >"$GITHUB_STEP_SUMMARY"; }
# refresh TITLE: runs the script, with a description that must reach GitHub as it is.
refresh() {
  jq -n --arg title "$1" --arg base "$BASE" '{$title, $base}' >"$tmp/refresh/refresh.json"
  # shellcheck disable=SC2016
  printf '%s $(touch %s/pwned) `id`\n' "$1" "$tmp" >"$tmp/refresh/body.md"
  echo "{\"lock\":\"$1\"}" >"$tmp/refresh/lock.json"
  : >"$FAKE/writes"
  "$here/open-pull-request.sh" "$tmp/refresh" >"$tmp/log" 2>&1
}
created() { grep -c '^POST repos/example/nemu/pulls$' "$FAKE/writes" || true; }
started() { grep -cx 'workflow run nemu-os.yml --repo example/nemu --ref refresh/nemu-os' "$FAKE/writes" || true; }

reset
refresh first
expect "the first run opens a pull request into canary" "1 canary" "$(created) $(jq -r .base "$FAKE/pull/json")"
expect "its description is what was written" "$(cat "$tmp/refresh/body.md")" "$(jq -r .body "$FAKE/pull/json")"
expect "no upstream text ran as a command" no "$([ -e "$tmp/pwned" ] && echo yes || echo no)"
expect "its commit changes only the lock" 'os/lock.json {"lock":"first"}' "$(jq -r '.tree[] | "\(.path) \(.content)"' "$FAKE/tree")"
expect "its commit starts at the compared one" "$tip" "$(jq -r '.parents | join(" ")' "$FAKE/commit")"
expect "the image checks start on it" 1 "$(started)"

echo '{"commits":[{"sha":"a","parents":[1],"author":{"login":"github-actions[bot]"}},{"sha":"b","parents":[1,2],"author":{"login":"person"}}]}' >"$FAKE/commits"
refresh second
expect "a second run opens no other" 0 "$(created)"
expect "it updates the open one" second "$(jq -r .title "$FAKE/pull/json")"
expect "the image checks start again" 1 "$(started)"

echo '{"commits":[{"sha":"c0ffee","parents":[1],"author":{"login":"person"}}]}' >"$FAKE/commits"
if refresh third; then code=0; else code=1; fi
expect "a person's commit is not overwritten" "1 0" "$code $(grep -c . "$FAKE/writes" || true)"
expect "the error names the commit" 1 "$(grep -c c0ffee "$tmp/log")"

echo closed >"$FAKE/pull/state"
refresh fourth
expect "after the last one closed, a run opens a new one" 1 "$(created)"

reset
if FORBID_PULLS=1 refresh fifth; then code=0; else code=1; fi
expect "the run fails when Actions may not open pull requests" 1 "$code"
expect "the branch is there to open one from" new-commit "$(cat "$FAKE/ref")"
expect "the summary links to it" 1 "$(grep -c 'compare/canary...refresh/nemu-os' "$GITHUB_STEP_SUMMARY")"
refresh sixth
expect "the next run opens it once that is allowed" 1 "$(created)"

refused_base() {
  if refresh base; then code=0; else code=1; fi
  expect "$1 is not built on" "1 0" "$code $(grep -c . "$FAKE/writes" || true)"
  expect "and the error names it" 1 "$(grep -cF "::error title=Refresh not opened::The refresh was made from '$BASE', $2" "$tmp/log")"
}
reset
RELATION=behind refresh seventh
expect "a base that canary has moved on from is fine" 1 "$(created)"
reset
RELATION=ahead refused_base "a commit that canary doesn't have" "which is not a commit of canary"
RELATION=diverged refused_base "a commit of another branch" "which is not a commit of canary"
RELATION='' refused_base "a commit that GitHub can't compare" "which GitHub could not compare with canary"
for base in null canary "${tip%?}" "$tip/../x" "$tip"$'\n'x "${tip%?}G"; do
  BASE=$base refused_base "the base '${base//$'\n'/ }'" "which is not a full commit SHA"
done

exit $failed
