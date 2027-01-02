#!/usr/bin/env bash
# Checks in the VM how this checkout's Core moves a Controller onto Wi-Fi: the
# real NetworkManager of the image in out/vm/, a simulated radio, and Core's
# network code in Core's own container, started from the compose file of this
# checkout. No Home runs and nothing else of Core does.
set -euo pipefail
cd "$(dirname "$0")/.."

files=out/vm/network-test
url=http://10.0.2.2:8000/network-test
password=correct-horse-battery
new_password=another-horse-battery

failed=0
guest() { vm/vm.sh run "${1:-60}"; }

# In the VM. network runs Core's container as the compose file says.
helpers="cd /run/network-test
export POSTGRES_PASSWORD=unused VALKEY_PASSWORD=unused
network() { docker compose --progress quiet run --rm --no-deps -T nemu-core nemu-core \"\$@\"; }
"'saved() { ls "$1/NetworkManager/system-connections" | sed "s/-[0-9a-f-]*\.nmconnection$//; s/\.nmconnection$//" | sort; }
on_air() { nmcli -g GENERAL.STATE,GENERAL.CONNECTION device show wlan0 | paste -sd" "; }
ssid() { nmcli -g 802-11-wireless.ssid connection show "$(nmcli -g GENERAL.CON-UUID device show wlan0)"; }
'
# check WHAT [SECONDS]: passes when the script on stdin succeeds in the VM.
check() {
  local output
  if output=$({ echo "$helpers"; cat; } | guest "${2:-60}" 2>&1); then
    echo "ok    $1"
  else
    printf 'FAIL  %s\n%s\n' "$1" "$output"
    failed=1
  fi
}
# on_guests WHAT: exactly what the Controller had before a change is back.
on_guests() {
  check "$1: the Controller is on the previous Wi-Fi again, and nothing else is saved" <<'EOF'
timeout 30 bash -c 'until nmcli -g GENERAL.STATE device show wlan0 | grep -q ^100; do sleep 0.5; done'
on_air; ssid; saved /etc; saved /run
[ "$(ssid)" = NemuGuests ] && [ "$(saved /etc)" = "$(printf 'Nemu Controller Wi-Fi\nSomebody else')" ] &&
  ! saved /run | grep Nemu && [ "$(network read </dev/null | tee /dev/stderr | jq -r .savedWifi)" = NemuGuests ]
EOF
}

rm -rf "$files"
mkdir -p "$files/core/usr/local/bin"
# The volume is the one of test-source.sh.
docker run --rm -v "$PWD/../platform:/src/platform:ro" -v "$PWD/$files:/out" \
  -v nemu-os-cargo:/cargo -e CARGO_HOME=/cargo/home -e CARGO_TARGET_DIR=/cargo/target \
  -w /src "$(sed -n 's/^FROM \(rust:[^ ]*\) AS builder$/\1/p' ../platform/core/Dockerfile)" bash -euo pipefail -c '
    cargo build --quiet --release --locked --example controller-network --manifest-path platform/core/Cargo.toml
    install -o "$1" -g "$2" /cargo/target/release/examples/controller-network /out/core/usr/local/bin/nemu-core
  ' - "$(id -u)" "$(id -g)"
# Core's own runtime stage, with the program above where the builder stage
# would leave Core.
docker build -q --platform linux/arm64 --target runtime --build-context "builder=$files/core" \
  -t nemu-core-network-test -f ../platform/core/Dockerfile "$files/core" >/dev/null
docker build -q --platform linux/arm64 -t nemu-access-points vm/network >/dev/null
docker save nemu-core-network-test nemu-access-points >"$files/images.tar"
cp ../infra/prod/docker-compose.yml "$files/docker-compose.yml"
printf 'services:\n  nemu-core:\n    image: nemu-core-network-test\n    pull_policy: never\n' \
  >"$files/docker-compose.override.yml"

cleanup() {
  local status=$?
  if [ $status -ne 0 ]; then vm/vm.sh log | tail -n 60 || true; fi
  vm/vm.sh down
}
trap cleanup EXIT
vm/vm.sh new
vm/vm.sh on
for ((tries = 0; tries < 150; tries++)); do
  ! guest 5 >/dev/null 2>&1 <<<'docker info && nmcli general status' || break
  sleep 2
done
check "the access points run on simulated radios" 180 <<EOF
set -e
systemctl stop nemu-first-start
mkdir -p /run/network-test && cd /run/network-test
curl -fsS --remote-name-all $url/docker-compose.yml $url/docker-compose.override.yml
curl -fsS $url/images.tar | docker load
modprobe mac80211_hwsim radios=5
docker run -d --name access-points --privileged --network none -e PASSWORD=$password nemu-access-points
pid=\$(docker inspect --format '{{.State.Pid}}' access-points)
for radio in phy1 phy2 phy3 phy4; do
  docker run --rm --privileged --network host --pid host nemu-access-points iw phy \$radio set netns \$pid
done
timeout 30 bash -c 'until docker exec access-points ls /ready; do sleep 0.5; done' || { docker logs access-points; false; }
# A Wi-Fi network that Nemu didn't save.
nmcli connection add type wifi ifname wlan0 con-name 'Somebody else' ssid Elsewhere autoconnect no
EOF
check "Core's container runs as Core's user, with the compose file's mounts" <<'EOF'
docker compose --progress quiet run --rm --no-deps -T nemu-core id -u </dev/null | grep -x 10001
docker compose config --format json | jq -e '.services["nemu-core"] |
  .environment.NEMU_SYSTEM_BUS_SOCKET == "/run/dbus/system_bus_socket" and
  any(.volumes[]; .target == "/run/dbus" and .read_only)'
EOF
check "read: the cable, the radio, and nothing that Docker made" <<'EOF'
docker network create --driver bridge other
network read </dev/null | tee /dev/stderr | jq -e '.savedWifi == null and
  ([.connections[].kind] | sort) == ["ethernet", "wifi"] and
  any(.connections[]; .kind == "ethernet" and .connected and .addresses[0] == "10.0.2.15") and
  any(.connections[]; .kind == "wifi" and (.connected | not) and .addresses == [] and .ssid == null)'
EOF
check "list: the networks that can be joined, and not the hidden and enterprise ones" 90 <<'EOF'
for try in {1..5}; do
  networks=$(network list </dev/null)
  echo "$networks"
  ! jq -e 'sort_by(.ssid) | map([.ssid, .needsPassword]) == [["NemuGuests", false], ["NemuHome", true]]' <<<"$networks" || exit 0
done
iw dev 2>/dev/null; nmcli device wifi list
exit 1
EOF
check "join and confirm a network without a password" 90 <<'EOF'
network join NemuGuests keep 60 </dev/null | tee /dev/stderr | jq -e '.connected and .state == "kept"' &&
  network read </dev/null | tee /dev/stderr | jq -e '.savedWifi == "NemuGuests" and
    any(.connections[]; .ssid == "NemuGuests" and .signal > 0 and (.addresses[0] | startswith("192.168.72.")))'
EOF
on_guests "after the confirmation"
check "traffic still takes the cable" <<<'ip route get 1.1.1.1 | tee /dev/stderr | grep "via 10.0.2.2 "'

check "a wrong password is named, and undone at once" 90 <<'EOF'
printf wrong-horse-battery | network join NemuHome keep 60 | tee /dev/stderr |
  jq -e '. == {reason: "wrongPassword", state: "undone"}'
EOF
on_guests "wrong password"
check "a network that isn't there is named" 90 <<'EOF'
printf wrong-horse-battery | network join Nowhere keep 60 | tee /dev/stderr |
  jq -e '. == {reason: "networkNotFound", state: "undone"}'
EOF
on_guests "network not found"

check "a join that waits for its confirmation is connected, and only in memory" 90 <<EOF
set -e
printf $password | network join NemuHome leave 25 | tee /dev/stderr |
  jq -e '.connected and .state.secondsLeft >= 23 and .state.secondsLeft <= 25'
[ "\$(docker ps --format '{{.Image}}' | grep -c nemu-core)" = 0 ]
on_air; ssid; saved /etc; saved /run
[ "\$(ssid)" = NemuHome ]
saved /run | grep -x 'Nemu Controller Wi-Fi'
! grep -r NemuHome /etc/NetworkManager/system-connections
ip -4 address show dev wlan0 | grep 192.168.71.
EOF
check "no second change starts meanwhile" <<'EOF'
! refused=$(network join NemuGuests keep 60 </dev/null 2>&1) && grep OnTrialAlready <<<"$refused" &&
  ! refused=$(network forget </dev/null 2>&1) && grep OnTrialAlready <<<"$refused"
EOF
check "with Core gone, NetworkManager undoes it" <<'EOF'
timeout 40 bash -c 'while [ "$(nmcli -g 802-11-wireless.ssid connection show "$(nmcli -g GENERAL.CON-UUID device show wlan0)")" != NemuGuests ]; do sleep 0.5; done'
EOF
on_guests "not confirmed"

check "a confirmed join replaces the saved Wi-Fi" 90 <<EOF
set -e
printf $password | network join NemuHome keep 60 | tee /dev/stderr | jq -e '.connected and .state == "kept"'
saved /etc
[ "\$(saved /etc)" = "\$(printf 'Nemu Controller Wi-Fi\nSomebody else')" ]
network read </dev/null | tee /dev/stderr | jq -e '.savedWifi == "NemuHome"'
EOF
check "the same network is joined again after its password changed" 120 <<EOF
set -e
docker exec access-points bash /access-points.sh password $new_password
printf $password | network join NemuHome keep 60 | tee /dev/stderr | jq -e '. == {reason: "wrongPassword", state: "undone"}'
printf $new_password | network join NemuHome keep 60 | tee /dev/stderr | jq -e '.connected and .state == "kept"'
saved /etc
[ "\$(saved /etc)" = "\$(printf 'Nemu Controller Wi-Fi\nSomebody else')" ]
EOF
check "a restart of NetworkManager keeps the confirmed Wi-Fi" 90 <<'EOF'
systemctl restart NetworkManager
timeout 60 bash -c 'until nmcli -g GENERAL.STATE device show wlan0 | grep -q ^100; do sleep 0.5; done'
[ "$(ssid)" = NemuHome ]
EOF
check "forget removes it, and nothing that Nemu didn't save" <<'EOF'
network forget </dev/null | tee /dev/stderr | jq -e '.savedWifi == null and all(.connections[]; .kind == "ethernet" or (.connected | not))' &&
  saved /etc && [ "$(saved /etc)" = "Somebody else" ]
EOF
check "no password is in the journal" <<<'! journalctl -b --no-pager | grep -e horse-battery'
check "the radio's rules are those of no country in particular" <<'EOF'
cat /sys/module/cfg80211/parameters/ieee80211_regdom | tee /dev/stderr | grep -x 00
EOF

exit $failed
