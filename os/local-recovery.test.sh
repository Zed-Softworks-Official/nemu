#!/usr/bin/env bash
# Tests local recovery in a container, with the drives, Rugix and systemd
# replaced: what each nemu-setup.json does, which drives count as a stick, how
# long a start without one waits, and that a power cut before any command of a
# Factory reset still ends with one whole reset.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != --inside ]; then
  image=$(jq -r .bakery lock.json)
  output=$(mktemp -d)
  trap 'rm -rf "${output:?}"' EXIT
  parts=(cases cuts:0 cuts:1 cuts:2 cuts:3)
  runs=()
  for part in "${parts[@]}"; do
    docker run --rm --init -v "$PWD/..:/repo:ro" --entrypoint /repo/os/local-recovery.test.sh \
      "$image" --inside "$part" >"$output/$part" 2>&1 &
    runs+=($!)
  done
  failed=0
  for i in "${!parts[@]}"; do
    wait "${runs[$i]}" || failed=1
    cat "$output/${parts[$i]}"
  done
  exit $failed
fi
# It empties /run/nemu-os and /opt/nemu.
[ -e /.dockerenv ] || { echo "--inside is for the container" >&2; exit 2; }

failed=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; [ $# -lt 2 ] || printf '%s\n' "$2"; failed=1; }
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "$(diff <(echo "$2") <(echo "$3"))"; fi; }

mkdir -p /fake /stubs /work /opt/nemu
cp -R /repo/os/recipes/nemu/files/. /
chmod 0755 /usr/lib/nemu-os/*
sed -i 's|^USB=.*|USB=/fake/usb|' /usr/lib/nemu-os/local-recovery
grep -qx USB=/fake/usb /usr/lib/nemu-os/local-recovery
unit=/usr/lib/systemd/system/nemu-local-recovery.service
WAIT_S=$(sed -n 's/^Environment=WAIT_S=//p' $unit)

config=/run/rugix/mounts/config
# A drive is a directory in /fake/drives. What a mount point holds reaches it
# only with a sync or umount, so a power cut loses the rest.
cat >/stubs/mount <<'STUB'
#!/bin/bash
mode=ro
case "$*" in
  "-t vfat,exfat -o ro,noexec,nosuid,nodev "*) device=$5 point=$6 ;;
  "-o remount,rw,noexec,nosuid,nodev /run/nemu-os/usb-stick") mode=rw point=$3 ;;
  "-o remount,rw /run/rugix/mounts/config") mode=rw point=$3 ;;
  "-o remount,ro /run/rugix/mounts/config") point=$3 ;;
  *) echo "unexpected: mount $*" >>/fake/unexpected; exit 1 ;;
esac
name=${point##*/}
if [ -n "${device:-}" ]; then
  [ -d "/fake/drives/${device##*/}" ] || exit 32
  echo "${device##*/}" >"/fake/mounts/$name"
  cp -a "/fake/drives/${device##*/}/." "$point"
fi
drive=$(cat "/fake/mounts/$name") || exit 32
[ $mode = ro ] || [ ! -e "/fake/$drive.read-only" ] || exit 32
echo "$drive $mode" >>/fake/mount.log
[ $mode = ro ] && rm -f "/fake/$name.rw" || touch "/fake/$name.rw"
STUB
cat >/stubs/flush <<'STUB'
#!/bin/bash
# flush POINT: a stick that was pulled out, or is full, fails.
name=${1##*/} drive=$(cat "/fake/mounts/${1##*/}" 2>/dev/null) || exit 1
if [ -e "/fake/$name.rw" ]; then
  [ ! -e "/fake/$drive.full" ] || exit 1
  rm -rf "/fake/drives/$drive.new"
  cp -a "$1" "/fake/drives/$drive.new"
  rm -rf "/fake/drives/$drive"
  mv "/fake/drives/$drive.new" "/fake/drives/$drive"
elif ! diff -r "$1" "/fake/drives/$drive" >/dev/null; then
  echo "unexpected: a write to $drive, which is read-only" >>/fake/unexpected
fi
STUB
cat >/stubs/sync <<'STUB'
#!/bin/bash
[ "$1" = -f ] && exec flush "$2"
echo "unexpected: sync $*" >>/fake/unexpected
STUB
cat >/stubs/umount <<'STUB'
#!/bin/bash
flush "$1" && rm -f "/fake/mounts/${1##*/}" "/fake/${1##*/}.rw" && find "$1" -mindepth 1 -delete
STUB
cat >/stubs/mountpoint <<'STUB'
#!/bin/bash
[ -e "/fake/mounts/${2##*/}" ]
STUB
cat >/stubs/findmnt <<'STUB'
#!/bin/bash
[ "$*" = "--noheadings --output SOURCE /run/rugix/mounts/config" ] && echo /dev/vda1
STUB
cat >/stubs/lsblk <<'STUB'
#!/bin/bash
case "$*" in
  "--noheadings --raw --output PKNAME /dev/vda1") cat /fake/system-drive ;;
  "--json --bytes --tree --output PATH,KNAME,TYPE,TRAN,RM,SIZE")
    [ ! -e /fake/late ] || [ "$(ls /fake/late | wc -l)" -ge 6 ] || { mktemp /fake/late/XXXX >/dev/null; echo '{"blockdevices":[]}'; exit; }
    cat /fake/lsblk.json
    ;;
  *) echo "unexpected: lsblk $*" >>/fake/unexpected; exit 1 ;;
esac
STUB
cat >/stubs/rugix-ctrl <<'STUB'
#!/bin/bash
case "$*" in
  "system info --json") cat /fake/system-info ;;
  "data wipe --yes --no-reboot")
    [ ! -e /fake/broken-wipe ] || exit 1
    mkdir -p /fake/drives/vda1/.rugix /run/rugix/mounts/config/.rugix
    touch /fake/drives/vda1/.rugix/wipe-data /run/rugix/mounts/config/.rugix/wipe-data
    ;;
  *) echo "unexpected: rugix-ctrl $*" >>/fake/unexpected; exit 1 ;;
esac
STUB
cat >/stubs/systemctl <<'STUB'
#!/bin/bash
echo "$*" >>/fake/systemctl.log
case "$*" in
  reboot) kill -9 0 ;;
  "start nemu-support-access.service") [ ! -e /fake/broken-sshd ] ;;
  *) echo "unexpected: systemctl $*" >>/fake/unexpected; exit 1 ;;
esac
STUB
cat >/stubs/sleep <<'STUB'
#!/bin/bash
[ "$1" != 0.25 ] || exec /usr/bin/sleep 0.25
STUB
chmod +x /stubs/*
export PATH=/stubs:$PATH

# As in first-start.test.sh.
cat >/work/cut.sh <<'STUB'
case "$0" in
  */local-recovery)
    commands=0
    set -T
    trap 'commands=$((commands + 1)); echo "$commands" >/fake/commands; [ "$commands" -ne "${CUT:-0}" ] || kill -9 0' DEBUG
    ;;
esac
STUB

drive() { # NAME TRAN RM SIZE [PARTITION]
  jq -nc --arg name "$1" --arg tran "$2" --argjson rm "$3" --argjson size "$4" --arg part "${5:-}" '
    {path: "/dev/\($name)", kname: $name, type: "disk", tran: $tran, rm: $rm, size: $size}
    + if $part == "" then {} else {children: [{path: "/dev/\($part)", kname: $part, type: "part", tran: null, rm: $rm, size: $size}]} end'
}
drives() { jq -sc '{blockdevices: .}' >/fake/lsblk.json; }
vda=$(drive vda virtio false 25769803776 vda1)

new_controller() {
  rm -rf /fake /run/nemu-os /run/rugix
  mkdir -p /fake/drives/vda1 /fake/mounts /fake/usb
  echo vda >/fake/system-drive
  echo '{"boot":{"activeGroup":"a","defaultGroup":"a"}}' >/fake/system-info
  : >/fake/erased
  drives <<<"$vda"
  new_home "old Home"
}
# The Home that first start makes.
new_home() { find /opt/nemu -mindepth 1 -delete; echo "$1" >/opt/nemu/home; }
home() { cat /opt/nemu/home 2>/dev/null || echo none; }
plug() { # JSON
  rm -rf /fake/drives/sda1
  mkdir -p /fake/drives/sda1
  printf '%s' "$1" >/fake/drives/sda1/nemu-setup.json
  plug_back
}
plug_back() { { echo "$vda"; drive sda usb true 8053063680 sda1; } | drives; }
pull() { drives <<<"$vda"; }
# One start: Rugix erases first if it was told to, then the script runs.
# Succeeds when the start goes on to the Home, and not when it restarts.
start() {
  rm -rf /run/nemu-os "$config" /fake/mounts/* /fake/*.rw
  if [ -e /fake/drives/vda1/.rugix/wipe-data ]; then
    find /opt/nemu -mindepth 1 -delete
    echo erased >>/fake/erased
    rm /fake/drives/vda1/.rugix/wipe-data
  fi
  mkdir -p "$config"
  cp -a /fake/drives/vda1/. "$config"
  echo vda1 >/fake/mounts/config
  { WAIT_S=${WAIT:-0} timeout 60 setsid --wait /usr/lib/nemu-os/local-recovery >>/work/log 2>&1; } 2>/dev/null
}
# Starts until one goes on to the Home.
settle() {
  local starts
  for ((starts = 0; starts < 4; starts++)); do ! start || return 0; done
  return 1
}
said() { paste -sd'|' /run/nemu-os/local-recovery 2>/dev/null; }
marked() { cat /fake/drives/sda1/nemu-reset-done.txt 2>/dev/null || echo no; }
erased() { grep -c . /fake/erased || true; }
unexpected() { cat /fake/unexpected 2>/dev/null || true; }

reset='{"version":1,"factoryReset":{"id":"2027-01-02"}}'
case "$2" in cuts:*)
  export BASH_ENV=/work/cut.sh
  new_controller
  plug "$reset"
  ! start || bad "the reset restarts the Controller"
  commands=$(cat /fake/commands)
  for ((cut = 1 + ${2#*:}; cut <= commands; cut += 4)); do
    for stick_is in "left in" "pulled out"; do
      what="cut before command $cut, stick $stick_is"
      new_controller
      plug "$reset"
      if CUT=$cut start; then bad "$what: it was cut"; fi
      [ "$stick_is" = "left in" ] || pull
      settle || bad "$what: the next starts finish" "$(tail -n 20 /work/log)"
      if [ "$(home)" = none ]; then
        [ "$stick_is" = "pulled out" ] || [ "$(marked)" = 2027-01-02 ] || bad "$what: the stick is marked"
      elif [ "$stick_is" = "left in" ] || [ "$(home)" != "old Home" ] || [ "$(marked)" != no ]; then
        bad "$what: everything or nothing is erased" "home: $(home), marked: $(marked)"
      fi
      # The stick goes back in, and first start has made another Home.
      plug_back
      if [ "$(home)" = none ]; then
        new_home "new Home"
        settle || true
        [ "$(home)" = "new Home" ] || bad "$what: the same stick doesn't erase the next Home"
        [ "$(marked)" = 2027-01-02 ] || bad "$what: the stick is marked once it is back"
        [ "$(said)" = "Reset done, remove the USB stick" ] || bad "$what: the screen says it is done" "$(said)"
      fi
      [ -z "$(unexpected)" ] || bad "$what" "$(unexpected)"
    done
  done
  [ "$failed" -ne 0 ] || ok "a power cut before every fourth of the $commands commands, from ${2#*:}"
  exit $failed
  ;;
esac

echo "== Factory reset"
new_controller
plug "$reset"
start || true
same "it restarts the Controller" reboot "$(cat /fake/systemctl.log)"
same "the screen says so first" "Resetting" "$(said)"
same "the stick is marked" 2027-01-02 "$(marked)"
settle || true
same "everything is erased, once" "none 1" "$(home) $(erased)"
same "then the screen says it is done" "Reset done, remove the USB stick" "$(said)"
new_home "new Home"
start || true
same "a second start with the same stick changes nothing" "new Home 1" "$(home) $(erased)"
rm /fake/drives/sda1/nemu-reset-done.txt
start || true
same "nor does a stick that lost its mark" "new Home 1 2027-01-02" "$(home) $(erased) $(marked)"
same "the stick is only written to be marked" "sda1 ro" "$(grep sda1 /fake/mount.log | tail -n 3 | head -n 1)"
plug '{"version":1,"factoryReset":{"id":"again"}}'
settle || true
same "another ID resets again" "none 2 again" "$(home) $(erased) $(marked)"
new_controller
plug "$reset"
echo 2027-01-02 >/fake/drives/sda1/nemu-reset-done.txt
start || true
same "an ID that reset another Controller" "old Home 0 Reset refused: the ID on the USB stick was used before" "$(home) $(erased) $(said)"
new_controller
plug '{"version":1,"factoryReset":{"id":"1"},"channel":"canary"}'
settle || true
same "a reset and a channel in one file" "none canary" "$(home) $(cat /run/nemu-os/channel)"

echo "== a reset that is refused"
refused() { # WHAT MESSAGE
  start || bad "$1: the start goes on"
  same "$1" "old Home 0 $2" "$(home) $(erased) $(said)"
  [ "$(marked)" = no ] && [ ! -e /fake/drives/vda1/nemu-reset ] || bad "$1: nothing is noted"
  pull
  start || true
  same "$1: nothing happens later" "old Home 0 " "$(home) $(erased) $(said)"
}
new_controller
plug "$reset"
touch /fake/sda1.read-only
refused "the stick is read-only" "Reset refused: the USB stick can't be written"
new_controller
plug "$reset"
touch /fake/sda1.full
refused "the stick is full" "Reset refused: the USB stick can't be written"
new_controller
plug "$reset"
echo '{"boot":{"activeGroup":"b","defaultGroup":"a"}}' >/fake/system-info
refused "a Trial start" "Reset refused while an OS update is being checked. Restart the Controller later"
new_controller
plug "$reset"
: >/fake/system-info
refused "Rugix doesn't answer" "Reset refused: the running System slot is unknown"
new_controller
plug "$reset"
touch /fake/vda1.read-only
refused "the Controller can't note it" "Reset refused: the Controller's drive can't be written"
new_controller
plug "$reset"
touch /fake/broken-wipe
refused "Rugix can't erase" "Reset refused: the Controller's drive can't be written"

echo "== a file that is refused"
ssh-keygen -q -t ed25519 -N '' -C 'sup port@example' -f /work/key
ssh-keygen -q -t ecdsa -N '' -C '' -f /work/other
key=$(cat /work/key.pub) other=$(cat /work/other.pub)
# refuses WHAT JSON REASON
refuses() {
  new_controller
  plug "$2"
  start || true
  same "$1" "old Home 0 nemu-setup.json refused: $3" "$(home) $(erased) $(said)"
  [ ! -e /run/nemu-os/support-access ] && [ ! -e /run/nemu-os/channel ] || bad "$1: nothing in it is done"
}
json=("it is not one JSON object")
refuses "no JSON" 'factoryReset: now' "${json[0]}"
refuses "an empty file" '' "${json[0]}"
refuses "a cut-off file" "${reset%?}" "${json[0]}"
refuses "two objects" "$reset $reset" "${json[0]}"
refuses "a list" "[$reset]" "${json[0]}"
version="its version is unknown to this NemuOS"
refuses "version 2" '{"version":2,"factoryReset":{"id":"1"}}' "$version"
refuses "no version" '{"factoryReset":{"id":"1"}}' "$version"
refuses "a version in quotes" '{"version":"1","factoryReset":{"id":"1"}}' "$version"
refuses "a large file" "{\"version\":1,\"note\":\"$(head -c 20000 /dev/zero | tr '\0' x)\",\"factoryReset\":{\"id\":\"1\"}}" "it is too large"
refuses "a member twice" '{"version":1,"factoryReset":{"id":"1"},"factoryReset":{"id":"2"}}' "it names something twice"
id="a reset needs an ID of letters, digits, dots and dashes"
refuses "a reset without an ID" '{"version":1,"factoryReset":{}}' "$id"
refuses "a reset that is no object" '{"version":1,"factoryReset":true}' "$id"
refuses "an empty ID" '{"version":1,"factoryReset":{"id":""}}' "$id"
refuses "an ID that is a number" '{"version":1,"factoryReset":{"id":1}}' "$id"
refuses "an ID of two lines" '{"version":1,"factoryReset":{"id":"1\n2"}}' "$id"
refuses "an ID with a path" '{"version":1,"factoryReset":{"id":"../1"}}' "$id"
refuses "another channel" '{"version":1,"channel":"nightly","factoryReset":{"id":"1"}}' "the Release channel is stable or canary"
one_key="support access needs exactly one public SSH key"
support() { jq -nc --arg key "$1" '{version: 1, supportAccess: {publicKey: $key}}'; }
refuses "no key" '{"version":1,"supportAccess":{}}' "$one_key"
refuses "a list of keys" "$(jq -nc --arg key "$key" '{version: 1, supportAccess: {publicKey: [$key]}}')" "$one_key"
refuses "two keys in two lines" "$(support "$key"$'\n'"$other")" "$one_key"
refuses "a key and a line break" "$(support "$key"$'\n')" "$one_key"
refuses "a second key after a carriage return" "$(support "$key"$'\r'"$other")" "$one_key"
refuses "options before the key" "$(support "command=\"sh\" $key")" "$one_key"
refuses "an option without quotes" "$(support "cert-authority $key")" "$one_key"
refuses "a private key" "$(support "$(cat /work/key)")" "$one_key"
refuses "a key twice" "$(support "$key" | sed 's/}}$/,"publicKey":"ssh-ed25519 AAAA"}}/')" "it names something twice"
refuses "a damaged key" "$(support "ssh-ed25519 AAAAC3NzaC1lZDI1")" "its public SSH key is damaged"
refuses "a key of another type than it says" "$(support "ssh-rsa $(cut -d' ' -f2 /work/key.pub)")" "its public SSH key is damaged"

echo "== support access"
for name in key other; do
  new_controller
  plug "$(support "$(cat /work/$name.pub)")"
  start || true
  same "a $(cut -d' ' -f1 /work/$name.pub) key turns it on" "Support access is on|start nemu-support-access.service" \
    "$(said)|$(cat /fake/systemctl.log)"
  same "only root reads the key, and it has no comment" "600 $(cut -d' ' -f1-2 /work/$name.pub)" \
    "$(stat -c %a /run/nemu-os/support-access) $(cat /run/nemu-os/support-access)"
done
rm /fake/systemctl.log
pull
start || true
same "without the stick, the next start has none" " no" \
  "$(cat /fake/systemctl.log 2>/dev/null) $([ -e /run/nemu-os/support-access ] && echo yes || echo no)"
new_controller
plug "$(support "$key")"
touch /fake/broken-sshd
start || true
same "it is not reported when the SSH server fails" "Support access could not be started no" \
  "$(said) $([ -e /run/nemu-os/support-access ] && echo yes || echo no)"
new_controller
plug "$(support "$key" | jq -c --argjson reset "$reset" '. + $reset')"
touch /fake/sda1.read-only
start || true
same "a refused reset leaves it on" "Reset refused: the USB stick can't be written|Support access is on" "$(said)"

echo "== the channel of a new Home"
new_controller
find /opt/nemu -mindepth 1 -delete
plug '{"version":1,"channel":"canary","future":{"field":1}}'
start || true
same "Canary, and an unknown field is ignored" "canary|A new Home will be on the canary channel" "$(cat /run/nemu-os/channel)|$(said)"
mkdir -p /opt/nemu/updater
touch /opt/nemu/updater/installed-release.json
start || true
same "a Home that is there is not mentioned" "" "$(said)"

echo "== what counts as a stick"
# ignored WHAT < DRIVES
ignored() {
  new_controller
  plug "$reset"
  { echo "$vda"; cat; } | drives
  start || true
  same "$1" "old Home 0 " "$(home) $(erased) $(said)"
}
ignored "a USB drive that isn't removable" < <(drive sda usb false 8053063680 sda1)
ignored "a card in the board's own reader" < <(drive sda mmc true 8053063680 sda1)
ignored "a reader without a card" < <(drive sda usb true 0 sda1)
new_controller
plug "$reset"
echo sda >/fake/system-drive
start || true
same "the removable USB drive that the system runs from" "old Home 0 " "$(home) $(erased) $(said)"
new_controller
plug "$reset"
: >/fake/system-drive
start || true
same "nothing, when that drive isn't known" "old Home 0 " "$(home) $(erased) $(said)"
new_controller
plug "$reset"
mv /fake/drives/sda1 /fake/drives/sda
{ echo "$vda"; drive sda usb true 8053063680; } | drives
start || true
same "a stick without partitions counts" Resetting "$(said)"
new_controller
plug "$reset"
mkdir /fake/drives/sdb1
{ echo "$vda"; drive sdb usb true 8053063680 sdb1; drive sda usb true 8053063680 sda1; } | drives
start || true
same "a stick without the file is passed over" Resetting "$(said)"

echo "== the time it takes"
elapsed() { # the time of one start in hundredths of a second
  local from to
  from=$(cut -d' ' -f1 /proc/uptime)
  WAIT=$1 start || true
  to=$(cut -d' ' -f1 /proc/uptime)
  echo $((10#${to/./} - 10#${from/./}))
}
new_controller
took=$(elapsed "$WAIT_S")
if [ "$took" -ge $((WAIT_S * 100)) ] && [ "$took" -lt $((WAIT_S * 100 + 100)) ]; then
  ok "a start without a stick takes $((took / 100)).$((took % 100))s, at most a second more than WAIT_S"
else
  bad "a start without a stick takes at most a second more than WAIT_S=$WAIT_S" "$took hundredths"
fi
[ "$WAIT_S" -le 5 ] || bad "WAIT_S is a few seconds"
new_controller
plug "$reset"
mkdir /fake/late
took=$(elapsed "$WAIT_S")
same "a stick that shows up late is found" Resetting "$(said)"
[ "$took" -lt 400 ] || bad "it doesn't wait on for others" "$took hundredths"
new_controller
plug "$reset"
mkdir -p /fake/late /fake/usb/1-1:1.0
echo 08 >/fake/usb/1-1:1.0/bInterfaceClass
elapsed 0 >/dev/null
same "one that the kernel has seen gets longer than WAIT_S" Resetting "$(said)"
new_controller
mkdir -p /fake/usb/1-1:1.0/host0/target0:0:0/0:0:0:0/block/sda /fake/usb/1-2:1.0
echo 08 >/fake/usb/1-1:1.0/bInterfaceClass
echo 03 >/fake/usb/1-2:1.0/bInterfaceClass
took=$(elapsed 0)
if [ "$took" -lt 100 ]; then ok "other USB devices don't"; else bad "other USB devices don't" "$took hundredths"; fi

echo "== the units"
for waits in docker.service nemu-first-start.service nemu-updater.service; do
  if grep '^Before=' $unit | grep -qw "$waits"; then ok "$waits waits for it"; else bad "$waits waits for it"; fi
done
same "nothing can enable the SSH server" 0 "$(grep -cx '\[Install\]' /usr/lib/systemd/system/nemu-support-access.service)"
same "nothing ran that shouldn't" "" "$(unexpected)"

echo "== the screen"
printf '#!/bin/bash\n[ "$1" = 5 ] && kill "$PPID"\n' >/stubs/sleep
printf '#!/bin/bash\nexit 1\n' >/stubs/curl
printf '#!/bin/bash\nexit 1\n' >/stubs/ip
chmod +x /stubs/*
printf 'Reset refused\nSupport access is on\n' >/run/nemu-os/local-recovery
same "every line of local recovery is on it" "Nemu Controller|Address: none yet|Setting up|Reset refused|Support access is on|" \
  "$(/usr/lib/nemu-os/screen 2>/dev/null | sed 's/\x1b\[[0-9?]*[A-Za-z]//g' | grep . | tr '\n' '|')"

exit $failed
