#!/usr/bin/env bash
# Starts the image in out/vm/ and checks what a Controller must do: first start
# with and without a network, the layout, what survives a restart, what
# listens, the trial guard, and how this checkout's Updater installs an OS
# release or goes back. The Home is the live Stable Release, so this needs the
# internet. After a fresh start, "test.sh updates" checks only the Updater, and
# "test.sh recovery" only what a USB stick does.
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in '' | updates | recovery) only=${1:-} ;; *) echo "Usage: os/vm/test.sh [updates|recovery]" >&2; exit 2 ;; esac

# Shorter than the image's, and long enough to check a Trial start. The
# Updater's health gate needs the image's own.
GUARD_S=${GUARD_S:-240}
START_S=$((GUARD_S + 600))
# From a network to a Home that can be claimed, on an emulated processor.
FIRST_START_S=${FIRST_START_S:-1800}
# From an offered OS release to one in the spare slot.
OS_UPDATE_S=${OS_UPDATE_S:-2400}
# From an install request to its result. The health gate gives up after 480 s.
OS_INSTALL_S=${OS_INSTALL_S:-1800}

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
# hook_saved WHAT VALUE: what Rugix's hook left for the trial guard.
hook_saved() { check "$1" <<<"grep -x $2 /run/nemu-os/requires-commit"; }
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

# The Home as the health gate wants it. Without a Zigbee adapter, Zigbee never
# works in the VM, and its container keeps restarting.
healthy() {
  check "$1: the Home is healthy and its containers run" 660 <<'EOF'
healthy() {
  curl -fsS --max-time 5 http://127.0.0.1:6368/api/health | jq -e '.db and .mqtt and .matter' &&
    [ "$(docker compose ps --services --status running | grep -v zigbee2mqtt | sort | paste -sd' ')" = \
      "mosquitto nemu-core nemu-matter postgres valkey" ]
}
cd /opt/nemu
until healthy >/dev/null 2>&1; do
  [ "$SECONDS" -lt 600 ] || { healthy; docker compose ps --all; exit 1; }
  sleep 2
done
EOF
}

# ask_updater REQUEST: the running Updater's answer, in the VM.
ask_updater='perl -MIO::Socket::UNIX -e '\''
  $updater = IO::Socket::UNIX->new("/opt/nemu/run/updater.sock") or die "no Updater: $!";
  print $updater "$ARGV[0]\n";
  print <$updater>'\'
version() { jq -r .osVersion "out/vm/test-source/$1/release.json"; }
# os_release WHAT FILTER: what the Updater says of the OS release on offer.
os_release() {
  check "$1" 120 <<EOF
$ask_updater '{"op":"status"}' | tee /dev/stderr | jq -e '.status.os.osRelease | $2'
EOF
}
# os_becomes WHAT SECONDS FILTER: waits until what the Updater says of the OS
# passes the filter.
os_becomes() {
  local since=$SECONDS os=null
  while [ $((SECONDS - since)) -lt "$2" ]; do
    # A request that a restart swallows is never answered.
    os=$(guest 20 2>/dev/null <<<"$ask_updater '{\"op\":\"localStatus\"}'" | jq -c .status.os 2>/dev/null) || os=null
    if jq -e "$3" <<<"$os" >/dev/null; then
      echo "ok    $1 after $((SECONDS - since))s"
      return
    fi
    ! jq -e '.lastUpdateResult.outcome == "failed"' <<<"$os" >/dev/null || break
    sleep 2
  done
  guest <<<'journalctl -b -u nemu-updater --no-pager | tail -n 40' || true
  die "$1: not after $((SECONDS - since))s: $os"
}
# ready_in KIND SLOT: the Updater has put the bundle in this slot.
ready_in() {
  os_becomes "the $1 bundle is ready in slot $2" "$OS_UPDATE_S" \
    ".update | .step == \"readyToRestart\" and .slot == \"$2\" and .targetOsVersion == \"$(version "$1")\""
}
# update_window in|out: the Update window is open now, or for the next hours it
# isn't. The Updater's own would open in the middle of a run at night.
update_window() {
  local first=23 hour
  [ "$1" = in ] || first=8
  hour=$((10#$(date -u +%H)))
  check "the Update window is set, with now $1side it" <<EOF
$ask_updater '$(printf '{"op":"setUpdateWindow","start":"%02d:00","end":"%02d:00","timezone":"UTC"}' \
  $(((hour + first) % 24)) $(((hour + first + 4) % 24)))' | tee /dev/stderr | jq -e .ok
EOF
}
install_now() {
  check "the Updater takes the request to install the $1 bundle" <<EOF
$ask_updater '{"op":"installOsRelease"}' | tee /dev/stderr | jq -e .started
EOF
}

# updates: slot a runs, with the image's own time for the trial guard.
updates() {
  echo "== this checkout's Updater writes an OS release"
  vm/test-source.sh offer good
  vm/test-source.sh inject || die "this checkout's Updater doesn't run in the VM"
  echo "ok    this checkout's Updater runs"
  update_window out
  check "the Updater names the OS that runs" <<EOF
$ask_updater '{"op":"localStatus"}' | tee /dev/stderr | jq -e '.status.os |
  .osVersion == "$(jq -r .osVersion out/vm/release.json)" and .board == "vm"'
EOF
  os_release "the Updater offers the good bundle" ".result == \"available\" and .osVersion == \"$(version good)\""
  ready_in good b
  check "slot b holds the good bundle" <<EOF
spare=\$(mktemp -d) && mount -o ro /dev/vda5 "\$spare" || exit 1
diff "\$spare/etc/nemu-os/release.json" - <<'JSON'
$(cat out/vm/test-source/good/release.json)
JSON
status=\$?
umount "\$spare"
exit \$status
EOF
  slots "slot a still runs and is confirmed" a a
  check "the Updater keeps no copy of the bundle" <<<'! ls /opt/nemu/updater/os-update.bundle'
  restart
  started "restart"
  ready_in good b
  healthy "restart"

  echo "== the Update window opens, and the power is cut during the health check"
  reset_stick trial
  update_window in
  os_becomes "the Updater checks the good bundle's health" "$START_S" '.update.step == "checkingHealth"'
  started "Trial start"
  slots "slot b runs on trial" b a
  recovery_says "Trial start" "Reset refused while an OS update is being checked. Restart the Controller later"
  vm/vm.sh stick out
  update_window out
  os_becomes "the health check goes on" 60 '.update.step == "checkingHealth"'
  vm/vm.sh cut
  vm/vm.sh on
  started "power cut"
  os_becomes "the good bundle waits for one more start" 600 '.update | .step == "readyToRestart" and .interruptedStarts == 1'
  slots "slot a runs again" a a
  healthy "power cut"

  echo "== an OS release that works"
  install_now good
  os_becomes "the good bundle is installed" "$OS_INSTALL_S" \
    ".osVersion == \"$(version good)\" and .lastUpdateResult.outcome == \"installed\""
  started "OS update"
  slots "slot b runs and is confirmed" b b
  check "the trial guard has stopped" <<<'timeout 50 bash -c "while systemctl is-active nemu-trial-guard; do sleep 1; done"'
  healthy "OS update"

  echo "== an OS release without Docker"
  vm/test-source.sh offer no-docker
  vm/test-source.sh check
  ready_in no-docker a
  install_now no-docker
  os_becomes "the no-docker bundle fell back" "$OS_INSTALL_S" \
    ".osVersion == \"$(version good)\" and (.lastUpdateResult | .outcome == \"fellBack\" and .reason == {kind: \"unhealthy\", service: \"docker\"})"
  started "fall back"
  slots "slot b runs again and is confirmed" b b
  healthy "fall back"
  check "the no-docker build is declined" <<<'grep -x test-no-docker /opt/nemu/updater/declined-builds'
  os_release "the Updater no longer offers it" '.result == "noneToInstall"'
  vm/test-source.sh check
  check "the next check leaves it alone" 200 <<'EOF'
cd /opt/nemu/updater
timeout 150 bash -c 'until jq -e ".lastHourlyCheck > 0" installed-release.json; do sleep 1; done' && sleep 20 && ! ls os-update.json os-update.bundle
EOF
}

canary_stick() { vm/vm.sh stick in <<<'{"version":1,"channel":"canary"}'; }
# reset_stick ID [KIND]
reset_stick() { vm/vm.sh stick in "${2:-fat}" <<<"{\"version\":1,\"factoryReset\":{\"id\":\"$1\"}}"; }
on_canary() {
  check "$1: the Home is on Canary" <<<'jq -e ".channel == \"canary\"" /opt/nemu/updater/installed-release.json'
}
# recovery_says WHAT LINE: local recovery said this at this start, and nothing
# else.
recovery_says() { check "$1: local recovery says \"$2\"" <<<"diff /run/nemu-os/local-recovery - <<<\"$2\""; }
# recovery_again WHAT LINE: without a restart, for a stick that is refused.
recovery_again() {
  check "$1: local recovery runs again" <<<'systemctl restart nemu-local-recovery'
  recovery_says "$1" "$2"
}
no_ssh() {
  check "$1: no SSH server runs and nothing would start one" <<'EOF'
! pgrep -a sshd && [ ! -e /run/nemu-os/support-access ] && ! ss --no-header --listening --numeric --tcp 'sport = :22' | grep . &&
  ! ss --no-header --listening --unix | grep -i ssh && ! systemctl list-units --plain --no-legend '*ssh*' | grep .
EOF
}
support_access() {
  check "$1: the Updater reports support access: $2" 90 <<EOF
timeout 60 bash -c 'until [ -S /opt/nemu/run/updater.sock ]; do sleep 1; done'
$ask_updater '{"op":"localStatus"}' | tee /dev/stderr | jq -e '.status.os.supportAccess == $2'
EOF
}

# recovery: a Home on Canary runs.
recovery() {
  local id tries
  vm/vm.sh stick out
  vm/test-source.sh offer good
  vm/test-source.sh inject || die "this checkout's Updater doesn't run in the VM"
  update_window out
  id=$(guest <<<"$identify | jq -r .controllerId")

  echo "== support access"
  vm/vm.sh stick in exfat </dev/null
  check "a USB stick with a key, and a channel for the Home that is there" <<'EOF'
set -e
cd /opt/nemu
ssh-keygen -q -t ed25519 -N '' -f named
ssh-keygen -q -t ed25519 -N '' -f other
timeout 20 bash -c 'until [ -b /dev/sda ]; do sleep 0.2; done'
mount -t exfat /dev/sda /mnt
jq -n --arg key "$(cat named.pub)" '{version: 1, supportAccess: {publicKey: $key}, channel: "stable"}' >/mnt/nemu-setup.json
umount /mnt
EOF
  restart
  started "support access"
  recovery_says "support access" "Support access is on"
  screen "support access" "Support access is on"
  check "the named key signs in as root" <<'EOF'
ssh -i /opt/nemu/named -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@127.0.0.1 id -u | grep -x 0
EOF
  check "another key can't, and no password is asked for" <<'EOF'
if answer=$(ssh -i /opt/nemu/other -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  root@127.0.0.1 id 2>&1 </dev/null); then exit 1; fi
echo "$answer"
grep -F 'Permission denied (publickey).' <<<"$answer"
EOF
  check "another user can't either" <<'EOF'
! ssh -i /opt/nemu/named -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null nemu-core@127.0.0.1 id
EOF
  support_access "support access" true
  answers "support access"
  on_canary "the stick asked for Stable"
  vm/vm.sh stick out
  restart
  started "without the stick"
  no_ssh "without the stick"
  support_access "without the stick" false
  check "without a stick, local recovery takes less than 6 seconds" <<'EOF'
at() { systemctl show --property "ExecMain${1}TimestampMonotonic" --value nemu-local-recovery; }
took=$((($(at Exit) - $(at Start)) / 1000))
echo "$took ms"
[ "$took" -gt 0 ] && [ "$took" -lt 6000 ]
EOF

  echo "== a Factory reset that is refused"
  check "files that a reset must erase" <<'EOF'
set -e
echo kept >/opt/nemu/test
touch /etc/NetworkManager/system-connections/test
sync
EOF
  reset_stick one read-only
  recovery_again "a read-only stick" "Reset refused: the USB stick can't be written"
  vm/vm.sh stick in <<<'{"version":2,"factoryReset":{"id":"one"}}'
  recovery_again "version 2" "nemu-setup.json refused: its version is unknown to this nemuOS"
  restart
  started "refused"
  answers "refused"
  check "refused: nothing was erased" <<<"$identify | jq -e '.controllerId == \"$id\"' && cat /opt/nemu/test"

  echo "== a Factory reset, and the power is cut"
  reset_stick one
  restart
  for ((tries = 0; tries < START_S * 2; tries++)); do
    ! vm/vm.sh log | grep -aF $'Resetting\e[K' >/dev/null || break
    sleep 0.5
  done
  vm/vm.sh cut
  screen "Factory reset" "Resetting"
  vm/vm.sh tear
  vm/vm.sh on "$GUARD_S"
  started "Factory reset"
  recovery_says "Factory reset" "Reset done, remove the USB stick"
  screen "Factory reset" "Reset done, remove the USB stick"
  check "everything on the data partition is gone" <<'EOF'
! ls /opt/nemu/test /etc/NetworkManager/system-connections/test && [ "$(journalctl --list-boots --no-pager --quiet | wc -l)" -eq 1 ] &&
  findmnt --noheadings --output SOURCE /run/rugix/mounts/data | grep -x /dev/vda6
EOF
  check "the request is marked done on the stick" <<'EOF'
mount -o ro /dev/sda1 /mnt && grep -x one /mnt/nemu-reset-done.txt
status=$?
umount /mnt
exit $status
EOF
  slots "slot a still runs and is confirmed" a a
  ready "Factory reset"
  check "it is another Controller, on Stable" <<EOF
$identify | tee /dev/stderr | jq -e '.controllerId != "$id"' && jq -e '.channel == "stable"' /opt/nemu/updater/installed-release.json
EOF
  id=$(guest <<<"$identify | jq -r .controllerId")
  restart
  started "the same stick"
  recovery_says "the same stick" "Reset done, remove the USB stick"
  answers "the same stick"
  check "the same stick changes nothing" <<<"$identify | jq -e '.controllerId == \"$id\"'"

  echo "== a Factory reset when the data partition is broken"
  vm/vm.sh cut
  vm/vm.sh tear
  reset_stick two
  vm/vm.sh on "$GUARD_S"
  for ((tries = 0; tries < START_S / 2; tries++)); do
    ! guest 5 >/dev/null 2>&1 <<<'grep -x "erased two" /run/rugix/mounts/config/nemu-reset && grep "^Reset done" /run/nemu-os/local-recovery' || break
    sleep 2
  done
  recovery_says "broken data partition" "Reset done, remove the USB stick"
  check "first start runs on a new data partition" <<'EOF'
findmnt --noheadings --output SOURCE /opt/nemu | grep '^/dev/vda6\[' && systemctl is-active nemu-first-start
EOF
}

vm/test-source.sh build
vm/test-source.sh bundle good
[ "$only" = recovery ] || vm/test-source.sh bundle no-docker
vm/vm.sh new
[ "$only" != recovery ] || canary_stick
if [ "$only" = updates ]; then vm/vm.sh on; else vm/vm.sh on "$GUARD_S"; fi

echo "== fresh start"
started "fresh start"
ready "fresh start"
screen "fresh start" "Setting up"
screen "fresh start" "Ready to claim at app.nemu.sh"
screen "fresh start" "Nemu Controller: Home"
screen "fresh start" "Address: 10.0.2.15"
host_daemons "fresh start"
check "the stand-in answers for Nemu's Convex, and nothing else does" <<'EOF'
for domain in convex.site convex.cloud; do
  [ "$(getent ahosts "nemu-os-test.$domain" | cut -d' ' -f1 | sort -u)" = 10.0.2.2 ] || exit 1
done
EOF
case "$only" in
  updates) updates; exit $failed ;;
  recovery) on_canary "fresh start"; recovery; exit $failed ;;
esac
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
check "no login prompt" <<<'! pgrep -a "getty|login$"'
no_ssh "fresh start"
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
hook_saved "Rugix told its hook that slot a is confirmed" false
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
hook_saved "Rugix told its hook that slot b is on trial" true
survived "Trial start"
started "after the trial"
slots "slot a runs again" a a
check "the trial guard caused the restart" <<<'journalctl -b -1 -u nemu-trial-guard --no-pager | grep "restarting the Controller"'

vm/vm.sh cut
vm/vm.sh on
started "power cut"
updates
survived "two OS updates"

echo "== a second Controller, with no network"
vm/vm.sh new
canary_stick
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
on_canary "a USB stick asked for it"

echo "== restart with no network"
vm/vm.sh cable out
restart
started "restart with no network"
check "there is no network" <<<'! ip -4 route | grep default'
answers "restart with no network"
host_daemons "restart with no network"
vm/vm.sh cable in
recovery

exit $failed
