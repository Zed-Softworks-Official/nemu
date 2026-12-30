#!/usr/bin/env bash
# Tests scripts/install.sh without installing anything: the claim link it
# prints names the Controller ID that Core reports, and the dashboard reads it
# from `controller`.
#
# Usage: scripts/install.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"

failed=0
fail() {
  echo "not ok - $*" >&2
  failed=1
}

controller="ctl_7f3a9c"

# A stand-in for curl that answers Core's /api/identify.
stubs="$(mktemp -d)"
trap 'rm -rf "$stubs"' EXIT
cat >"$stubs/curl" <<STUB
#!/bin/sh
case "\$*" in
  *http://127.0.0.1:6368/api/identify*) printf '{"controllerId":"${controller}","name":"Home"}\n' ;;
  *) exit 7 ;;
esac
STUB
chmod +x "$stubs/curl"

link="$(PATH="$stubs:$PATH" NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; claim_link "$(controller_id)"' sh "$root/scripts/install.sh")"
expected="https://app.nemu.sh/setup?controller=${controller}"
[[ "$link" == "$expected" ]] || fail "claim link: got '$link', want '$expected'"

odd="$(NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; claim_link "a b/c"' sh "$root/scripts/install.sh")"
[[ "$odd" == "https://app.nemu.sh/setup?controller=a%20b%2Fc" ]] || fail "claim link does not encode the Controller ID: '$odd'"

grep -q "params.has('controller')" "$root/apps/dashboard/src/app/setup/page.tsx" \
  || fail "the dashboard setup page no longer reads the controller parameter"

if grep -nE 'https://[^ ]*:6368|lan\.nemu\.sh|NEMU_LAN_ZONE=|NEMU_TLS' "$root/scripts/install.sh"; then
  fail "install.sh still names LAN HTTPS, lan.nemu.sh, or the LAN TLS settings"
fi

if [[ -f "$root/apps/web/public/install.sh" ]] && ! cmp -s "$root/scripts/install.sh" "$root/apps/web/public/install.sh"; then
  fail "apps/web/public/install.sh differs from scripts/install.sh"
fi

# A Home's .env gets the Valkey and MQTT passwords once, beside the PostgreSQL
# one.
env_file="$stubs/env"
printf 'POSTGRES_PASSWORD=pg\nTZ=UTC' >"$env_file"
NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; ensure_passwords "$2"; ensure_passwords "$2"' sh "$root/scripts/install.sh" "$env_file"
grep -qx 'POSTGRES_PASSWORD=pg' "$env_file" || fail "the PostgreSQL password changed: $(cat "$env_file")"
grep -qx 'TZ=UTC' "$env_file" || fail "the last line lost its value: $(cat "$env_file")"
for key in VALKEY_PASSWORD MQTT_CORE_PASSWORD MQTT_ZIGBEE2MQTT_PASSWORD MQTT_MATTER_PASSWORD; do
  [[ "$(grep -c "^${key}=" "$env_file")" == 1 ]] || fail "want one ${key}: $(cat "$env_file")"
  grep -qE "^${key}=[0-9a-f]{48}$" "$env_file" || fail "${key} is not 48 hex digits: $(cat "$env_file")"
done
[[ "$(cut -d= -f2 "$env_file" | sort -u | wc -l)" == 6 ]] || fail "two passwords are the same: $(cat "$env_file")"
printf 'VALKEY_PASSWORD=chosen\nMQTT_CORE_PASSWORD=kept\n' >"$env_file"
NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; ensure_passwords "$2"' sh "$root/scripts/install.sh" "$env_file"
grep -qx 'VALKEY_PASSWORD=chosen' "$env_file" || fail "an existing Valkey password was replaced: $(cat "$env_file")"
grep -qx 'MQTT_CORE_PASSWORD=kept' "$env_file" || fail "an existing MQTT password was replaced: $(cat "$env_file")"
[[ "$(wc -l <"$env_file")" == 4 ]] || fail "want the two missing MQTT passwords added: $(cat "$env_file")"

# A Release from before the Restarter still installs; a broken Restarter doesn't.
extract_restarter() {
  printf '%s' "$1" >"$stubs/signed.json"
  rm -f "$stubs/restarter"
  NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; channel=stable
    if release_has_restarter "$2" amd64; then extract_host_binary "$2" restarter/amd64.base64 restarter Restarter; fi' \
    sh "$root/scripts/install.sh" "$stubs" >/dev/null 2>&1
}
extract_restarter '{"stackFiles":[{"path":"archiver/amd64.base64","contents":"aGk="}]}' \
  || fail "a Release without a Restarter does not install"
[[ ! -e "$stubs/restarter" ]] || fail "a Restarter came from a Release that has none"
extract_restarter '{"stackFiles":[{"path":"restarter/amd64.base64","contents":"aGk="}]}' \
  || fail "a Release with a Restarter does not install"
[[ "$(cat "$stubs/restarter")" == hi ]] || fail "the Restarter was not decoded"
if extract_restarter '{"stackFiles":[{"path":"restarter/amd64.base64","contents":""}]}'; then
  fail "a Release with an empty Restarter installs"
fi

if [[ "$failed" -ne 0 ]]; then
  exit 1
fi
echo "ok - install.sh prints a claim link with the Controller ID and keeps its Valkey and MQTT passwords"
