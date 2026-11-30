#!/usr/bin/env bash
# Runs verify-capability-migration.sh on a PATH without initdb, so it takes the Docker path, with
# cargo stubbed to pass or fail. Each run must exit with cargo's result and leave no container.
#
# Usage: verify-capability-migration.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
verify="$here/verify-capability-migration.sh"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

bin="$scratch/bin"
mkdir "$bin"
IFS=: read -ra path_dirs <<<"$PATH"
for dir in "${path_dirs[@]}"; do
  for tool in "$dir"/*; do
    name="${tool##*/}"
    case "$name" in initdb | pg_ctl | createdb | cargo) continue ;; esac
    if [[ -x "$tool" && ! -e "$bin/$name" ]]; then
      ln -s "$tool" "$bin/$name"
    fi
  done
done
printf '#!/usr/bin/env bash\nexit "${STUB_CARGO_EXIT}"\n' >"$bin/cargo"
chmod +x "$bin/cargo"

label="nemu.verify-capability-migration"
containers() {
  docker ps -aq --filter "label=$label" | wc -l
}

failed=0

# run <name> <cargo exit> <expected script exit>
run() {
  local before after status=0
  before="$(containers)"
  STUB_CARGO_EXIT="$2" PATH="$bin" bash "$verify" >"$scratch/$1.log" 2>&1 || status=$?
  after="$(containers)"
  if [[ "$status" -ne "$3" ]]; then
    echo "not ok - $1 exited $status, expected $3" >&2
    cat "$scratch/$1.log" >&2
    failed=1
  fi
  if [[ "$after" -ne "$before" ]]; then
    echo "not ok - $1 left a container behind" >&2
    failed=1
  fi
}

run "passing tests" 0 0
run "failing tests" 1 1

if [[ "$failed" -eq 0 ]]; then
  echo "ok - verify-capability-migration"
fi
exit "$failed"
