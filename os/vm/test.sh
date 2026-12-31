#!/usr/bin/env bash
# Starts the image in out/vm/ and checks what a Controller must do: the layout,
# what survives a restart, what listens, and the trial guard.
set -euo pipefail
cd "$(dirname "$0")/.."

# Shorter than the image's, and long enough to start and confirm a slot.
GUARD_S=${GUARD_S:-240}
START_S=$((GUARD_S + 600))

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

vm/vm.sh new
vm/vm.sh on "$GUARD_S"

echo "== fresh start"
started "fresh start"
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
  sed -E 's/^(\S+) .*:(\S+)\s+\S+:\*\s+users:\(\("([^"]+)".*/\1 \2 \3/' | sort -u | tee /tmp/listening
# A DHCP client answers on 68 and 546, IPv6 router discovery needs icmp6.
! grep -vxE 'udp 5353 avahi-daemon|udp (68|546) NetworkManager|icmp6 (58|ipv6-icmp) NetworkManager' /tmp/listening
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

exit $failed
