#!/usr/bin/env bash
# Tests in a container when the trial guard restarts the Controller, with Rugix,
# systemd and the clock replaced.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != --inside ]; then
  exec docker run --rm --init -v "$PWD/..:/repo:ro" --entrypoint /repo/os/trial-guard.test.sh \
    "$(jq -r .bakery lock.json)" --inside
fi
# It replaces the system's own programs.
[ -e /.dockerenv ] || { echo "--inside is for the container" >&2; exit 2; }

failed=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; [ $# -lt 2 ] || printf '%s\n' "$2"; failed=1; }

mkdir -p /fake /stubs
cp -R /repo/os/recipes/nemu/files/. /
chmod 0755 /usr/lib/nemu-os/*
GUARD_S=$(sed -n 's/^Environment=GUARD_S=//p' /usr/lib/systemd/system/nemu-trial-guard.service)
export GUARD_S

# Each answer is for one look of the guard. The last one stays.
cat >/stubs/rugix-ctrl <<'STUB'
#!/bin/bash
[ "$*" = "system info --json" ] || { echo "unexpected: rugix-ctrl $*" >>/fake/unexpected; exit 1; }
answer=$(head -n 1 /fake/answers)
[ "$(wc -l </fake/answers)" -eq 1 ] || sed -i 1d /fake/answers
[ "$answer" != fails ] || exit 1
echo "$answer"
STUB
cat >/stubs/systemctl <<'STUB'
#!/bin/bash
echo "$*" >>/fake/systemctl.log
STUB
# Reads /proc/uptime for the guard.
cat >/stubs/cut <<'STUB'
#!/bin/bash
cat /fake/uptime
STUB
# Five minutes pass at a time. After an hour the guard is still waiting.
cat >/stubs/sleep <<'STUB'
#!/bin/bash
uptime=$(($(cat /fake/uptime) + 300))
echo "$uptime" >/fake/uptime
[ "$uptime" -lt 3600 ] || { touch /fake/waiting; kill "$PPID"; }
STUB
printf '#!/bin/bash\n' | tee /stubs/journalctl >/stubs/sync
chmod +x /stubs/*
export PATH=/stubs:$PATH

confirmed='{"boot":{"activeGroup":"a","defaultGroup":"a"}}'
trial='{"boot":{"activeGroup":"b","defaultGroup":"a"}}'
no_default='{"boot":{"activeGroup":"b"}}'

# As Rugix Ctrl 1.5.1 does it: files named RANK-NAME, with the operation and the
# stage as arguments, and it goes on when one fails.
rugix_starts() { # REQUIRES_COMMIT
  local hook
  for hook in /etc/rugix/hooks/boot/post-init/[0-9]*-*; do
    RUGIX_REQUIRES_COMMIT=$1 "$hook" boot post-init || true
  done
}
# guard WHAT REQUIRES_COMMIT EXPECTED ANSWER...: EXPECTED is "restarts at
# SECONDS", "stops" or "waits".
guard() {
  local what=$1 requires_commit=$2 expected=$3 happened=stops
  shift 3
  rm -rf /fake/* /run/nemu-os
  printf '%s\n' "$@" >/fake/answers
  echo 0 >/fake/uptime
  [ "$requires_commit" = "no hook" ] || rugix_starts "$requires_commit"
  { /usr/lib/nemu-os/trial-guard >/fake/log 2>&1; } 2>/dev/null || true
  [ ! -e /fake/waiting ] || happened=waits
  [ "$(cat /fake/systemctl.log 2>/dev/null)" != "reboot --force --force" ] || happened="restarts at $(cat /fake/uptime)"
  if [ "$happened" = "$expected" ] && [ ! -e /fake/unexpected ]; then
    ok "$what: it $expected"
  else
    bad "$what: it $expected" "it $happened; $(cat /fake/log /fake/unexpected 2>/dev/null)"
  fi
}

echo "== Rugix says which slot runs"
guard "a confirmed slot" false stops "$confirmed"
guard "a Trial start that nobody confirms" true "restarts at $GUARD_S" "$trial"
guard "a Trial start that is confirmed in time" true stops "$trial" "$confirmed"

echo "== Rugix can't say"
guard "a Trial start, no answer" true "restarts at $GUARD_S" fails
guard "a Trial start, no default slot" true "restarts at $GUARD_S" "$no_default"
guard "a Trial start, no answer any more" true "restarts at $GUARD_S" "$trial" fails
guard "a confirmed slot, no answer" false waits fails
guard "a confirmed slot, no default slot" false waits "$no_default"
guard "nothing was saved" "no hook" waits fails

echo "== Rugix says so later, and something else was saved"
guard "confirmed after all" true stops fails "$confirmed"
guard "a trial after all" false "restarts at $GUARD_S" fails "$trial"

exit $failed
