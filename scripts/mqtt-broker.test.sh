#!/usr/bin/env bash
# Runs the real Mosquitto of infra/prod/docker-compose.yml and of
# docker-compose.dev.yml, each from its own service definition, and checks the
# MQTT authentication rules (ADR-0019): anonymous connections are refused, and
# Core and each Protocol adapter reach only their own topics. The production
# passwords come from install.sh, as on a new Controller. A Home whose .env has
# no MQTT password yet keeps an anonymous broker.
#
# Needs Docker with the compose plugin. The test clients run inside the broker's
# container, so no port is published.
#
# Usage: scripts/mqtt-broker.test.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"

failed=0
fail() {
  echo "not ok - $*" >&2
  failed=1
}

work="$(mktemp -d)"
projects=()
cleanup() {
  for project in "${projects[@]}"; do
    IFS='|' read -r name dir file <<<"$project"
    docker compose --project-directory "$dir" --project-name "$name" -f "$file" \
      down --remove-orphans >/dev/null 2>&1 || true
  done
  docker run --rm -v "$work:/work" eclipse-mosquitto:2 rm -rf /work/prod /work/legacy >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# Starts the mosquitto service of a compose file as container NAME and waits
# until it accepts the given login.
start_broker() {
  local name="$1" dir="$2" file="$3" user="$4" password="$5"
  projects+=("$name|$dir|$file")
  local output
  if ! output="$(docker compose --project-directory "$dir" --project-name "$name" -f "$file" \
    run --detach --rm --name "$name" mosquitto 2>&1)"; then
    echo "$output" >&2
    return 1
  fi
  local login=()
  if [[ -n "$user" ]]; then
    login=(-u "$user" -P "$password")
  fi
  for _ in $(seq 1 50); do
    if docker exec "$name" mosquitto_pub "${login[@]}" -t probe -m up >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  docker logs "$name" >&2 || true
  echo "$name did not start" >&2
  return 1
}

# Subscribes to # as one login, runs the publishes, and prints the
# "topic payload" lines that login heard.
heard() {
  local broker="$1" user="$2" password="$3" publishes="$4"
  docker exec "$broker" sh -c "
    mosquitto_sub -u '$user' -P '$password' -t '#' -v -W 2 >/tmp/heard 2>/dev/null &
    sleep 0.5
    $publishes
    wait
    cat /tmp/heard
  " 2>/dev/null || true
}

pub() {
  printf "mosquitto_pub -u '%s' -P '%s' -t '%s' -m x;" "$1" "$2" "$3"
}

expect_heard() {
  local label="$1" listener="$2" topic="$3" output="$4"
  grep -qx "$topic x" <<<"$output" || fail "$label: $listener did not hear $topic"
}

expect_not_heard() {
  local label="$1" listener="$2" topic="$3" output="$4"
  ! grep -qx "$topic x" <<<"$output" || fail "$label: $listener heard $topic"
}

check_rules() {
  local label="$1" broker="$2" core="$3" zigbee="$4" matter="$5"

  if docker exec "$broker" mosquitto_pub -t zigbee2mqtt/lamp/set -m x >/dev/null 2>&1; then
    fail "$label: an anonymous connection was accepted"
  fi
  if docker exec "$broker" mosquitto_pub -u nemu-core -P wrong -t zigbee2mqtt/lamp/set -m x >/dev/null 2>&1; then
    fail "$label: a wrong password was accepted"
  fi
  if docker exec "$broker" mosquitto_pub -u nemu-matter -P "$core" -t matter/1 -m x >/dev/null 2>&1; then
    fail "$label: the Matter adapter logged in with Core's password"
  fi

  local core_heard
  core_heard="$(heard "$broker" nemu-core "$core" "
    $(pub zigbee2mqtt "$zigbee" zigbee2mqtt/lamp)
    $(pub zigbee2mqtt "$zigbee" zigbee2mqtt/bridge/devices)
    $(pub zigbee2mqtt "$zigbee" matter/1)
    $(pub zigbee2mqtt "$zigbee" matter/bridge/devices)
    $(pub nemu-matter "$matter" matter/1)
    $(pub nemu-matter "$matter" matter/bridge/response/health/check)
    $(pub nemu-matter "$matter" zigbee2mqtt/lamp)
    $(pub nemu-matter "$matter" zigbee2mqtt/bridge/devices)
  ")"
  expect_heard "$label" "Core" zigbee2mqtt/lamp "$core_heard"
  expect_heard "$label" "Core" zigbee2mqtt/bridge/devices "$core_heard"
  expect_heard "$label" "Core" matter/1 "$core_heard"
  expect_heard "$label" "Core" matter/bridge/response/health/check "$core_heard"
  [[ "$(grep -c . <<<"$core_heard")" == 4 ]] \
    || fail "$label: an adapter published outside its namespace: $core_heard"

  local matter_heard
  matter_heard="$(heard "$broker" nemu-matter "$matter" "
    $(pub nemu-core "$core" matter/bridge/request/commission)
    $(pub nemu-core "$core" matter/bridge/request/health/check)
    $(pub nemu-core "$core" matter/1/set)
    $(pub nemu-core "$core" matter/1/capability-ids)
    $(pub nemu-core "$core" matter/bridge/response/health/check)
    $(pub nemu-core "$core" matter/1)
    $(pub nemu-core "$core" matter/bridge/devices)
    $(pub nemu-core "$core" zigbee2mqtt/lamp/set)
    $(pub nemu-core "$core" zigbee2mqtt/bridge/request/permit_join)
  ")"
  for topic in matter/bridge/request/commission matter/bridge/request/health/check \
    matter/1/set matter/1/capability-ids matter/bridge/response/health/check; do
    expect_heard "$label" "the Matter adapter" "$topic" "$matter_heard"
  done
  for topic in matter/1 matter/bridge/devices zigbee2mqtt/lamp/set zigbee2mqtt/bridge/request/permit_join; do
    expect_not_heard "$label" "the Matter adapter" "$topic" "$matter_heard"
  done

  local zigbee_heard
  zigbee_heard="$(heard "$broker" zigbee2mqtt "$zigbee" "
    $(pub nemu-core "$core" zigbee2mqtt/lamp/set)
    $(pub nemu-core "$core" 'zigbee2mqtt/Kitchen/Lamp/set')
    $(pub nemu-core "$core" zigbee2mqtt/lamp/get)
    $(pub nemu-core "$core" zigbee2mqtt/bridge/request/permit_join)
    $(pub nemu-core "$core" matter/1/set)
    $(pub nemu-core "$core" matter/bridge/request/commission)
  ")"
  for topic in zigbee2mqtt/lamp/set zigbee2mqtt/Kitchen/Lamp/set zigbee2mqtt/lamp/get \
    zigbee2mqtt/bridge/request/permit_join; do
    expect_heard "$label" "zigbee2mqtt" "$topic" "$zigbee_heard"
  done
  for topic in matter/1/set matter/bridge/request/commission; do
    expect_not_heard "$label" "zigbee2mqtt" "$topic" "$zigbee_heard"
  done
}

password() {
  sed -n "s/^$1=//p" "$2"
}

# A new Controller: the compose file and mosquitto.conf from the Release, and
# the .env that install.sh writes.
prod="$work/prod"
mkdir -p "$prod/mosquitto"
cp "$root/infra/prod/docker-compose.yml" "$prod/docker-compose.yml"
cp "$root/infra/prod/mosquitto/mosquitto.conf" "$prod/mosquitto/mosquitto.conf"
printf 'POSTGRES_PASSWORD=pg\n' >"$prod/.env"
NEMU_INSTALL_SOURCED=1 sh -c '. "$1"; ensure_passwords "$2"' sh "$root/scripts/install.sh" "$prod/.env"
core="$(password MQTT_CORE_PASSWORD "$prod/.env")"
zigbee="$(password MQTT_ZIGBEE2MQTT_PASSWORD "$prod/.env")"
matter="$(password MQTT_MATTER_PASSWORD "$prod/.env")"
broker="nemu-mqtt-test-prod-$$"
start_broker "$broker" "$prod" "$prod/docker-compose.yml" nemu-core "$core"
check_rules production "$broker" "$core" "$zigbee" "$matter"
if docker logs "$broker" 2>&1 | grep -qF -e "$core" -e "$zigbee" -e "$matter"; then
  fail "production: a password is in the broker's Service log"
fi

broker="nemu-mqtt-test-dev-$$"
start_broker "$broker" "$root" "$root/docker-compose.dev.yml" nemu-core nemu-core-dev
check_rules development "$broker" nemu-core-dev zigbee2mqtt-dev nemu-matter-dev

# A Home the Updater of an earlier Release brought to this one: no MQTT
# password in .env yet.
legacy="$work/legacy"
mkdir -p "$legacy/mosquitto"
cp "$prod/docker-compose.yml" "$legacy/docker-compose.yml"
cp "$prod/mosquitto/mosquitto.conf" "$legacy/mosquitto/mosquitto.conf"
printf 'POSTGRES_PASSWORD=pg\nVALKEY_PASSWORD=v\n' >"$legacy/.env"
start_broker "nemu-mqtt-test-legacy-$$" "$legacy" "$legacy/docker-compose.yml" "" "" \
  || fail "a Home without MQTT passwords lost its anonymous broker"

if [[ "$failed" -ne 0 ]]; then
  exit 1
fi
echo "ok - the broker refuses anonymous logins and keeps Core and each adapter to its own topics"
