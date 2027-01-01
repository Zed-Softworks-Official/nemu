#!/usr/bin/env bash
# Starts the image in out/vm/ and checks what a Controller must do: first start
# with and without a network, the layout, what survives a restart, what
# listens, the trial guard, and what this checkout's Updater does with an OS
# release. The Home it installs is the live Stable Release, so this needs the
# internet. "test.sh updates" checks only the Updater, after a fresh start.
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in '' | updates) only=${1:-} ;; *) echo "Usage: os/vm/test.sh [updates]" >&2; exit 2 ;; esac

# Shorter than the image's, and long enough to start and confirm a slot.
GUARD_S=${GUARD_S:-240}
START_S=$((GUARD_S + 600))
# From a network to a Home that can be claimed, on an emulated processor.
FIRST_START_S=${FIRST_START_S:-1800}
# From an offered OS release to one in the spare slot.
OS_UPDATE_S=${OS_UPDATE_S:-2400}

failed=0
cleanup() {
  local status=$?
  if [ $status -ne 0 ]; then vm/vm.sh log | tail -n 60 || true; fi
  vm/vm.sh down
}
trap cleanup EXIT

guest() { vm/vm.sh run "${1:-60}"; }
# check WHAT [SECONDS]: passes when the script on stdin succeeds in the VM.
check() {
  local output
  if output=$(guest "${2:-60}" 2>&1); then
    echo "ok    $1"
  else
    printf 'FAIL  %s\n%s\n' "$1" "$output"
    failed=1
  fi
}
die() { echo "FAIL  $*"; exit 1; }

boot=none
# Waits for a start other than the last one and for all of its units.
started() {
  local now end=$((SECONDS + START_S))
  while [ $SECONDS -lt $end ]; do
    now=$(guest 5 2>/dev/null <<<'cat /proc/sys/kernel/random/boot_id') || now=$boot
    if [ "$now" != "$boot" ]; then
      boot=$now
      check "$1: every unit started" 300 <<<'systemctl is-system-running --wait || { systemctl --failed; false; }'
      return
    fi
    sleep 2
  done
  die "$1: no start within ${START_S}s"
}
restart() { guest 20 <<<'systemctl reboot' >/dev/null 2>&1 || true; }
restart_into_spare() { guest 20 <<<'rugix-ctrl system reboot --spare' >/dev/null 2>&1 || true; }
slots() {
  check "$1" <<EOF
rugix-ctrl system info --json | tee /dev/stderr | jq -e '.boot.activeGroup == "$2" and .boot.defaultGroup == "$3"'
EOF
}
still_running() {
  local uptime
  uptime=$(guest <<<'cut -d. -f1 /proc/uptime')
  if [ "$uptime" -le $((GUARD_S + 20)) ]; then sleep $((GUARD_S + 20 - uptime)); fi
  check "$1" <<EOF
[ "\$(cat /proc/sys/kernel/random/boot_id)" = "$boot" ] && [ "\$(cut -d. -f1 /proc/uptime)" -gt "$GUARD_S" ]
EOF
}

identify='curl -fsS --max-time 10 http://127.0.0.1:6368/api/identify'
# ready WHAT: first start finishes with an open Claim window, with no input.
ready() {
  local since=$SECONDS
  while [ $((SECONDS - since)) -lt "$FIRST_START_S" ]; do
    if guest 20 >/dev/null 2>&1 <<<"[ -e /opt/nemu/.first-start/finished ] && $identify | jq -e .claimable"; then
      echo "ok    $1: the Home answers and its Claim window is open after $((SECONDS - since))s"
      return
    fi
    sleep 5
  done
  guest <<<'cat /run/nemu-os/first-start; journalctl -b -u nemu-first-start --no-pager | tail -n 40; docker ps -a' || true
  die "$1: no open Claim window within ${FIRST_START_S}s"
}
answers() {
  check "$1: the Home answers" 660 <<<"timeout 600 bash -c 'until $identify; do sleep 2; done'"
}
# screen WHAT LINE: the screen has shown this line since the disk was made.
screen() {
  local tries
  for ((tries = 0; tries < 15; tries++)); do
    if vm/vm.sh log | grep -aF "$2"$'\e[K' >/dev/null; then
      echo "ok    $1: the screen says \"$2\""
      return
    fi
    sleep 2
  done
  echo "FAIL  $1: the screen never said \"$2\""
  failed=1
}
host_daemons() {
  check "$1: Nemu's host services run" 120 <<'EOF'
systemctl is-active nemu-updater nemu-logs nemu-archiver nemu-restarter &&
  timeout 90 bash -c 'for name in updater logs archiver restarter; do
    until [ -S /opt/nemu/run/$name.sock ]; do sleep 1; done
  done'
EOF
}

# ask_updater REQUEST: the running Updater's answer, in the VM.
ask_updater='perl -MIO::Socket::UNIX -e '\''
  $updater = IO::Socket::UNIX->new("/opt/nemu/run/updater.sock") or die "no Updater: $!";
  print $updater "$ARGV[0]\n";
  print <$updater>'\'
# os_release KIND RESULT: what the Updater says of the bundle that
# test-source.sh offers.
os_release() {
  check "the Updater says the $1 bundle is $2" 120 <<EOF
$ask_updater '{"op":"status"}' | tee /dev/stderr | jq -e '.status.os.osRelease |
  .result == "$2" and .osVersion == "$(jq -r .osVersion "out/vm/test-source/$1/release.json")"'
EOF
}
# prepared KIND SLOT: the Updater puts the bundle in this slot, and says so.
prepared() {
  local since=$SECONDS os=null
  while [ $((SECONDS - since)) -lt "$OS_UPDATE_S" ]; do
    os=$(guest 60 2>/dev/null <<<"$ask_updater '{\"op\":\"localStatus\"}'" | jq -c .status.os) || os=null
    if jq -e --arg slot "$2" '.update | .step == "readyToRestart" and .slot == $slot' <<<"$os" >/dev/null; then
      echo "ok    the $1 bundle is ready in slot $2 after $((SECONDS - since))s"
      return
    fi
    ! jq -e .lastUpdateResult <<<"$os" >/dev/null || break
    sleep 5
  done
  guest <<<'journalctl -b -u nemu-updater --no-pager | tail -n 40' || true
  die "the $1 bundle is not ready in slot $2 after $((SECONDS - since))s: $os"
}
# updates SLOT: SLOT is the one that runs. Leaves the VM with this checkout's
# Updater on the test source.
updates() {
  local spare=b partition=/dev/vda5
  if [ "$1" = b ]; then spare=a partition=/dev/vda4; fi
  echo "== this checkout's Updater and an OS release"
  vm/test-source.sh offer good
  vm/test-source.sh inject || die "this checkout's Updater doesn't run in the VM"
  echo "ok    this checkout's Updater runs"
  check "the Updater names the OS that runs" <<EOF
$ask_updater '{"op":"localStatus"}' | tee /dev/stderr | jq -e '.status.os |
  .osVersion == "$(jq -r .osVersion out/vm/release.json)" and .board == "vm"'
EOF
  os_release good available
  prepared good $spare
  check "slot $spare holds the good bundle" <<EOF
spare=\$(mktemp -d) && mount -o ro $partition "\$spare" || exit 1
diff "\$spare/etc/nemu-os/release.json" - <<'JSON'
$(cat out/vm/test-source/good/release.json)
JSON
status=\$?
umount "\$spare"
exit \$status
EOF
  slots "slot $1 still runs and is confirmed" "$1" "$1"
  check "the Updater keeps no copy of the bundle" <<<'! ls /opt/nemu/updater/os-update.bundle'
}

vm/test-source.sh build
vm/test-source.sh bundle good
vm/vm.sh new
vm/vm.sh on "$GUARD_S"

echo "== fresh start"
started "fresh start"
ready "fresh start"
screen "fresh start" "Setting up"
screen "fresh start" "Ready to claim at app.nemu.sh"
screen "fresh start" "Nemu Controller: Home"
screen "fresh start" "Address: 10.0.2.15"
host_daemons "fresh start"
if [ "$only" = updates ]; then
  updates a
  exit $failed
fi
first_id=$(guest <<<"$identify | jq -r .controllerId")
if vm/vm.sh convex | awk -v id="$first_id" \
  '/^\/controllers\/register / && index($0, id) { registered = 1 }
   registered && /^\/controllers\/claim-window .*"open":true/ { opened = 1 }
   END { exit !opened }'; then
  echo "ok    Convex heard that this Controller's Claim window is open"
else
  echo "FAIL  Convex heard of no open Claim window"
  failed=1
fi
check "a new Home is on Stable" <<<'jq -e ".channel == \"stable\"" /opt/nemu/updater/installed-release.json'
check "what first start made is on the data partition" <<'EOF'
for path in /opt/nemu/.env /etc/systemd/system/nemu-updater.service /etc/avahi/services/nemu.service; do
  [ -s "$path" ] && df --output=source "$path" | grep -x /dev/vda6 || { echo "$path is not"; exit 1; }
done
EOF
check "Avahi announces the Home" 120 <<EOF
grep 'controllerId=$first_id' /etc/avahi/services/nemu.service || exit 1
for try in {1..30}; do
  journalctl -b -u avahi-daemon --no-pager | grep 'Service "Nemu on .*successfully established' && exit
  sleep 2
done
journalctl -b -u avahi-daemon --no-pager | tail -n 40
exit 1
EOF
slots "slot a runs and is confirmed" a a

check "OS identity file is the build's" <<EOF
diff /etc/nemu-os/release.json - <<'JSON'
$(cat out/vm/release.json)
JSON
EOF

check "two System slots and a data partition" <<'EOF'
lsblk -bnro NAME,SIZE,MOUNTPOINTS
[ "$(lsblk -bnro SIZE /dev/vda | tail -n +2 | head -5 | paste -sd' ')" = "268435456 268435456 268435456 4294967296 4294967296" ]
findmnt --noheadings --output SOURCE /run/rugix/mounts/data | grep -x /dev/vda6
EOF

check "the system partition is read-only" <<'EOF'
findmnt -no OPTIONS /run/rugix/mounts/system | grep -E '^ro,' && ! touch /run/rugix/mounts/system/x
EOF

check "what must last is on the data partition" <<'EOF'
for path in /opt/nemu /var/lib/docker /var/lib/containerd /var/log/journal /etc/systemd/system \
  /etc/NetworkManager/system-connections /var/lib/NetworkManager /var/lib/bluetooth; do
  findmnt -no SOURCE "$path" | grep '^/dev/vda6\[' || { echo "$path is not"; exit 1; }
done
[ -s /run/rugix/state/machine-id ]
EOF

check "the journal is persistent and capped" <<'EOF'
journalctl --header | grep "^File path: /var/log/journal/" &&
  systemd-analyze cat-config systemd/journald.conf | grep -x 'SystemMaxUse=500M'
EOF

check "Docker runs a container with its data on the data partition" 300 <<'EOF'
set -e
[ "$(docker info --format '{{.DockerRootDir}}')" = /var/lib/docker ]
docker compose version
tar -C /usr/bin -c rugix-ctrl | docker import - nemu-os-test
docker run --rm --network none nemu-os-test /rugix-ctrl --version
EOF

check "NetworkManager, Avahi, time sync and D-Bus run" <<<'systemctl is-active NetworkManager avahi-daemon systemd-timesyncd dbus'
check "the clock zone is UTC" <<<'[ "$(date +%Z)" = UTC ]'
check "user 10001 has a name" <<<'getent passwd 10001 | grep ^nemu-core:'
check "no SSH server and no login prompt" <<<'! command -v sshd && ! pgrep -a "sshd|getty|login$"'
check "a kernel panic restarts the Controller" <<<'grep -E "panic=[1-9]" /proc/cmdline'

check "nothing unexpected listens" <<'EOF'
ss --no-header --numeric --processes --listening --tcp --udp --raw --sctp --vsock |
  sed -E 's/^(\S+)(\s+\S+){3}\s+(\S+)\s+\S+\s+users:\(\("([^"]+)".*/\1 \3 \4/' | sort -u | tee /tmp/listening
# A DHCP client answers on 68 and 546, IPv6 router discovery needs icmp6. The
# Matter adapter is node, and the Updater runs from memory under the name 1.
! grep -vxE '(udp \S+:5353 avahi-daemon|udp \S+:(68|546) NetworkManager|icmp6 \S+:(58|ipv6-icmp) NetworkManager'\
'|udp \S+:(5353|5540) node|(tcp|udp) \S+:6368 nemu-core|(tcp|udp) \S+:6369 1|tcp 127\.0\.0\.1:(1883|6370|6371) docker-proxy)' /tmp/listening
EOF

check "files written for the restart" <<'EOF'
set -e
echo kept >/opt/nemu/test
echo lost >/etc/nemu-os-test
echo lost >/var/lib/nemu-os-test
cat >/etc/systemd/system/nemu-os-test.service <<'UNIT'
[Service]
ExecStart=/bin/sleep infinity
[Install]
WantedBy=multi-user.target
UNIT
systemctl enable nemu-os-test.service
cp /etc/machine-id /opt/nemu/machine-id
sync
EOF

survived() {
  check "$1: the file in /opt/nemu is there" <<<'grep -x kept /opt/nemu/test'
  check "$1: the files elsewhere are gone" <<<'! ls /etc/nemu-os-test /var/lib/nemu-os-test'
  check "$1: the machine ID is the same" <<<'cmp /etc/machine-id /opt/nemu/machine-id'
  check "$1: a unit installed on the Controller runs" <<<'systemctl is-active nemu-os-test.service'
  check "$1: Docker still has its image" <<<'docker image inspect nemu-os-test'
  answers "$1"
  host_daemons "$1"
  check "$1: it is the same Controller" <<<"$identify | jq -e '.controllerId == \"$first_id\"'"
  check "$1: first start doesn't run again" <<<'! systemctl is-active nemu-first-start && ! journalctl -b -u nemu-first-start --no-pager | grep "Setting up"'
}

echo "== restart"
restart
started "restart"
slots "slot a runs and is confirmed" a a
survived "restart"

echo "== Trial start that nobody confirms"
check "the bundle installs into the spare slot" 1800 <<EOF
rugix-ctrl update install http://10.0.2.2:8000/nemu-os-vm.rugixb \
  --bundle-hash $(cat out/vm/nemu-os-vm.rugixb-hash) --reboot no
EOF
still_running "the trial guard leaves the confirmed system alone"
restart_into_spare
started "Trial start"
slots "slot b runs on trial" b a
survived "Trial start"
started "after the trial"
slots "slot a runs again" a a
check "the trial guard caused the restart" <<<'journalctl -b -1 -u nemu-trial-guard --no-pager | grep "restarting the Controller"'

echo "== Trial start that is confirmed"
restart_into_spare
started "Trial start"
slots "slot b runs on trial" b a
check "slot b is confirmed" <<<'rugix-ctrl system commit'
still_running "the trial guard leaves the confirmed slot alone"
restart
started "restart"
slots "slot b runs and is confirmed" b b
survived "slot switch"

updates b

echo "== a second Controller, with no network"
vm/vm.sh new
vm/vm.sh on "$GUARD_S"
vm/vm.sh cable out
started "no network"
screen "no network" "Waiting for network"
screen "no network" "Address: none yet"
check "no network: first start waits" <<<'systemctl is-active nemu-first-start && [ ! -e /opt/nemu/.env ]'
vm/vm.sh cable in
# About a quarter of what the images unpack to.
check "first start goes on when the network comes" 1260 <<'EOF'
snapshots=/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs
timeout 1200 bash -c "until [ -e /opt/nemu/.first-start/images-incomplete ] && [ \$(du -sm $snapshots | cut -f1) -ge 300 ]; do sleep 1; done"
EOF

echo "== a power cut while the images download"
vm/vm.sh cut
vm/vm.sh on "$GUARD_S"
started "power cut"
check "the power was cut during the download, and it starts over" 660 <<'EOF'
timeout 600 bash -c 'until journalctl -b -u nemu-first-start --no-pager | grep "Total reclaimed space"; do sleep 1; done'
EOF
check "PostgreSQL starts to make its database" 1260 <<<"timeout 1200 bash -c 'until [ -e /opt/nemu/.first-start/data-incomplete ]; do sleep 1; done'"

echo "== a power cut while the Home starts for the first time"
vm/vm.sh cut
vm/vm.sh on "$GUARD_S"
started "power cut"
ready "power cut"
check "two Controllers have two IDs" <<<"$identify | tee /dev/stderr | jq -e '.controllerId != \"$first_id\"'"

echo "== restart with no network"
vm/vm.sh cable out
restart
started "restart with no network"
check "there is no network" <<<'! ip -4 route | grep default'
answers "restart with no network"
host_daemons "restart with no network"

exit $failed
