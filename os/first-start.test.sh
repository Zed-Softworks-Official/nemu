#!/usr/bin/env bash
# Tests first start in a container, against a made-up Release: what it writes,
# that a failure or a power cut anywhere leads to a clean retry, and that what
# the image carries is the same as elsewhere in the repository.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != --inside ]; then
  image=$(jq -r .bakery lock.json)
  output=$(mktemp -d)
  trap 'rm -rf "$output"' EXIT
  # The power cuts take the longest, so four containers share them.
  parts=(cases cuts:0 cuts:1 cuts:2 cuts:3)
  runs=()
  for part in "${parts[@]}"; do
    docker run --rm --init -v "$PWD/..:/repo:ro" --entrypoint /repo/os/first-start.test.sh \
      "$image" --inside "$part" >"$output/$part" 2>&1 &
    runs+=($!)
  done
  failed=0
  for i in "${!parts[@]}"; do
    if wait "${runs[$i]}"; then
      # All of `cases`, and only what differs of the others.
      sed -n "$([ "$i" -eq 0 ] && echo p || echo '/^== a power cut/,$p')" "$output/${parts[$i]}"
    else
      cat "$output/${parts[$i]}"
      failed=1
    fi
  done
  exit $failed
fi
# It empties /opt/nemu and /etc/systemd/system.
[ -e /.dockerenv ] || { echo "--inside is for the container" >&2; exit 2; }

failed=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; [ $# -lt 2 ] || printf '%s\n' "$2"; failed=1; }
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "$(diff <(echo "$2") <(echo "$3"))"; fi; }

carried=/usr/share/nemu-os/first-start
mkdir -p /fake /stubs /work
cp -R /repo/os/recipes/nemu/files/. /
chmod 0755 /usr/lib/nemu-os/*

echo "== what the image carries"
same "the release key is the installer's" \
  "$(sed -n 's/^RELEASE_PUBLIC_KEY="\(.*\)"$/\1/p' /repo/scripts/install.sh)" "$(cat $carried/release-public-key)"
same "the Zigbee settings are the ones of infra/prod" \
  "$(cat /repo/infra/prod/zigbee2mqtt/configuration.yaml)" "$(cat $carried/zigbee2mqtt.yaml)"
same "the list of Matter roots is the installer's" \
  "$(cat /repo/scripts/matter-roots.sha256)" "$(cat /repo/os/matter-roots.sha256)"

cat >/stubs/systemctl <<'STUB'
#!/bin/bash
echo "$*" >>/fake/systemctl.log
[ ! -e /fake/broken-systemctl ] || exit 1
[ "$1" != enable ] || touch /fake/daemons
STUB
chmod +x /stubs/systemctl
# The Updater writes the same units (its own test compares them to these).
(
  export PATH=/stubs:$PATH NEMU_INSTALL_SOURCED=1
  mkdir -p /work/daemons
  touch /work/daemons/{log-reader,archiver,restarter}
  sh -c '. /repo/scripts/install.sh
    install_updater_service; for daemon in log_reader archiver restarter; do "install_$daemon" /work/daemons; done
    download_file() { :; }; detect_primary_interface() { echo eth0; }; write_files' >/dev/null
)
for unit in "$carried"/units/*; do
  same "${unit##*/} is the installer's" "$(cat "/etc/systemd/system/${unit##*/}")" "$(cat "$unit")"
done
installer_env=$(sed -E '/^PRIMARY_INTERFACE=/d; s/=[0-9a-f]{48}$/=SECRET/' /opt/nemu/.env | sort)

# --- A made-up Release, and stand-ins for everything around the script.
openssl genpkey -algorithm ed25519 -out /work/key.pem 2>/dev/null
openssl pkey -in /work/key.pem -pubout -outform DER | tail -c 32 | base64 >/work/release-public-key
cp /work/release-public-key $carried/release-public-key
mkdir -p $carried/matter/paa-roots $carried/matter/cd-roots
echo paa >$carried/matter/paa-roots/a.der
echo cd >$carried/matter/cd-roots/b.der

cat >/work/updater <<'STUB'
#!/bin/bash
[ "$*" = "bootstrap --channel $(cat /fake/channel)" ] || { echo "asked: $*" >&2; exit 2; }
[ "$NEMU_DIR $NEMU_RELEASE_BASE_URL" = "/opt/nemu https://get.nemu.sh" ] || exit 2
[ ! -e /fake/broken-bootstrap ] || exit 1
installed=$NEMU_DIR/updater/installed-release.json
# The real one leaves a Home that has a Platform version alone.
[ -z "$(jq -r '.platformVersion // empty' "$installed" 2>/dev/null)" ] || exit 0
cmp -s "$NEMU_DIR/updater/manifests/$3.json" "/fake/$3.json" || exit 3
version=$(jq -r .manifest.platformVersion "/fake/$3.json")
echo "$version" >>/fake/installs
echo "# $version" >"$NEMU_DIR/docker-compose.yml"
mkdir -p "$NEMU_DIR/mosquitto"
echo "# $version" >"$NEMU_DIR/mosquitto/mosquitto.conf"
printf '{"channel":"%s","platformVersion":"%s"}\n' "$3" "$version" >"$installed"
STUB

sign() {
  printf '%s' "$2" >/work/signed
  openssl pkeyutl -sign -inkey "$3" -rawin -in /work/signed -out /work/signature
  printf '{"manifest":%s,"signature":"%s"}' "$2" "$(base64 -w0 /work/signature)" >"/fake/$1.json"
}
release() {
  jq -nc --arg updater "$(base64 -w0 /work/updater)" --arg version "${1:-0.1.0}" \
    '{platformVersion: $version, updater: {arm64: $updater}, stackFiles: [
      ("log-reader", "archiver", "restarter") | {path: "\(.)/arm64.base64", contents: (. | @base64)}]}'
}
sign stable "$(release)" /work/key.pem
sign canary "$(release)" /work/key.pem

cat >/stubs/curl <<'STUB'
#!/bin/bash
for argument in "$@"; do
  case "$argument" in http*) url=$argument ;; -o) output=next ;; *) [ "${output:-}" != next ] || output=$argument ;; esac
done
core_up() {
  [ -e /fake/core ] && [ "$(cat /fake/images)" != damaged ] && /stubs/database works &&
    [ ! -e /fake/broken-core ] && ! cmp -s /fake/core /fake/bad-core
}
case "$url" in
  https://get.nemu.sh/releases/*.json)
    if [ -s /fake/answers ]; then
      read -r status code < /fake/answers
      sed -i 1d /fake/answers
      printf '%s' "$code"
      exit "$status"
    fi
    # A slow Core answers now, and somebody claims it.
    [ ! -e /fake/slow-core ] || { rm -f /fake/slow-core /fake/broken-core; touch /fake/claimed; }
    cp "/fake/${url##*/}" "$output"
    printf 200
    ;;
  http://127.0.0.1:6368/api/health)
    if [ -s /fake/booting ]; then sed -i 1d /fake/booting; exit 7; fi
    core_up || exit 7
    ;;
  http://127.0.0.1:6368/api/identify)
    core_up || exit 7
    if [ -s /fake/registering ]; then
      sed -i 1d /fake/registering
      echo '{"name":"Home","registered":false}'
    else
      jq -nc --arg id "ctl_$(cksum </opt/nemu/volumes/postgres/data | /usr/bin/cut -d' ' -f1)" \
        --argjson claimable "$([ -e /fake/claimed ] && echo false || echo true)" \
        '{name: "Home", registered: true, controllerId: $id, claimable: $claimable}'
    fi
    ;;
  *) echo "unexpected: curl $*" >>/fake/unexpected; exit 1 ;;
esac
STUB

# PostgreSQL: it takes a while to make its database. One that was only half made
# never works again, and one made with another password refuses Core.
cat >/stubs/database <<'STUB'
#!/bin/bash
cd /opt/nemu/volumes/postgres 2>/dev/null || exit 1
case "$1" in
  start)
    if [ -z "$(ls -A)" ]; then
      echo 16 >PG_VERSION
      [ ! -e /fake/cut-database ] || { mv /fake/cut-database /fake/was-cut; kill -9 0; }
      touch /fake/setting-up
    elif [ -e /fake/setting-up ]; then
      rm /fake/setting-up
      if [ -e /fake/database-dies ]; then
        rm /fake/database-dies
        echo 1 >/fake/restarts
      else
        { sed -n 's/^POSTGRES_PASSWORD=//p' ../../.env; openssl rand -hex 8; } >data
      fi
    fi
    ;;
  listens) [ -e PG_VERSION ] && [ ! -e /fake/setting-up ] ;;
  works) [ "$(head -n 1 data 2>/dev/null)" = "$(sed -n 's/^POSTGRES_PASSWORD=//p' ../../.env)" ] ;;
esac
STUB

cat >/stubs/docker <<'STUB'
#!/bin/bash
echo "$*" >>/fake/docker.log
down() { rm -f /fake/{postgres,core,mosquitto,restarts}; }
case "$PWD $*" in "/ compose -p nemu down --remove-orphans" | "/ compose -p nemu down --remove-orphans --volumes") down; exit ;; esac
[ "$PWD" = /opt/nemu ] && [ -s .env ] && [ -s docker-compose.yml ] || exit 1
start() { touch /fake/postgres; [ "$(cat /fake/images)" = damaged ] || /stubs/database start; }
case "$*" in
  # Docker takes an image it knows for complete, and pulls nothing.
  "compose pull")
    [ ! -e /fake/broken-pull ] && ! cmp -s docker-compose.yml /fake/bad-pull || exit 1
    [ -e /fake/images ] || echo unwritten >/fake/images
    [ ! -e /fake/cut-pull ] || { mv /fake/cut-pull /fake/was-cut; kill -9 0; }
    ;;
  "image prune --all --force") rm -f /fake/images ;;
  "compose up -d postgres") start ;;
  # It keeps a container whose settings file is another now.
  "compose up -d --remove-orphans")
    start
    cp docker-compose.yml /fake/core
    [ -e /fake/mosquitto ] || cp mosquitto/mosquitto.conf /fake/mosquitto
    ;;
  "compose exec -T postgres pg_isready "*"-h 127.0.0.1"*) [ -e /fake/postgres ] && /stubs/database listens ;;
  "compose exec -T postgres psql -h 127.0.0.1 -U nemu -d nemu "*) [ -e /fake/postgres ] && /stubs/database works ;;
  "compose ps --all --quiet postgres") [ ! -e /fake/postgres ] || echo postgres-1 ;;
  "inspect --format {{.RestartCount}} postgres-1") cat /fake/restarts 2>/dev/null || echo 0 ;;
  "compose down"*) ! cmp -s docker-compose.yml /fake/bad-pull && down ;;
  *) echo "unexpected: docker $*" >>/fake/unexpected; exit 1 ;;
esac
STUB

cat >/stubs/sync <<'STUB'
#!/bin/bash
if [ $# -eq 0 ]; then
  [ "$(cat /fake/images 2>/dev/null)" != unwritten ] || echo written >/fake/images
  rm -rf /fake/drive
  cp -a /opt/nemu/.first-start /fake/drive
fi
exec /usr/bin/sync "$@"
STUB

cat >/stubs/findmnt <<'STUB'
#!/bin/bash
[ "$*" = "--noheadings --nofsroot --output SOURCE --mountpoint /opt/nemu" ] && echo /dev/nvme0n1p6
STUB
cat >/stubs/lsblk <<'STUB'
#!/bin/bash
case "$*" in
  "--noheadings --raw --output PKNAME /dev/nvme0n1p6") echo nvme0n1 ;;
  "--noheadings --raw --nodeps --bytes --output SIZE /dev/nvme0n1") cat /fake/drive-bytes ;;
  *) echo "unexpected: lsblk $*" >>/fake/unexpected; exit 1 ;;
esac
STUB

for command in apt apt-get dpkg snap pip; do
  printf '#!/bin/bash\necho "unexpected: %s $*" >>/fake/unexpected\nexit 1\n' "$command" >"/stubs/$command"
done
printf '#!/bin/bash\n' >/stubs/sleep
chmod +x /stubs/*
export PATH=/stubs:$PATH

# Kills the script and all it started before its command number CUT, as a power
# cut would.
cat >/work/cut.sh <<'STUB'
case "$0" in
  */first-start)
    commands=0
    set -T
    trap 'commands=$((commands + 1)); echo "$commands" >/fake/commands; [ "$commands" -ne "${CUT:-0}" ] || kill -9 0' DEBUG
    ;;
esac
STUB

mkfifo /work/terminal
exec 8<>/work/terminal

new_controller() {
  rm -rf /opt/nemu /etc/systemd/system /etc/avahi/services
  mkdir -p /opt/nemu /etc/systemd/system /etc/avahi/services
  rm -rf /fake/{postgres,core,booting,mosquitto,setting-up,restarts,database-dies,drive,images,installs,bad-core,bad-pull,daemons,answers,registering,claimed,unexpected,was-cut,docker.log,systemctl.log}
  echo stable >/fake/channel
  echo 64000000000 >/fake/drive-bytes
  restart
}
restart() { rm -rf /run/nemu-os; }
# What wasn't written yet is lost, and Docker starts the containers again by itself.
power_returns() {
  rm -rf /opt/nemu/.first-start /fake/setting-up
  [ ! -e /fake/drive ] || cp -a /fake/drive /opt/nemu/.first-start
  [ "$(cat /fake/images 2>/dev/null)" != unwritten ] || echo damaged >/fake/images
  [ ! -e /fake/postgres ] || [ "$(cat /fake/images)" = damaged ] || database start
}
# Nothing ever answers what the script reads from its input.
first_start() { { timeout 60 setsid --wait /usr/lib/nemu-os/first-start <&8 >>/work/log 2>&1; } 2>/dev/null; }
state() { cat /run/nemu-os/first-start 2>/dev/null; }
finished() { [ -e /opt/nemu/.first-start/finished ]; }
next_start() { restart; finished || first_start; }
secrets() { grep -hE '=[0-9a-f]{48}$' /opt/nemu/.env; }
home() {
  local file
  find /opt/nemu /etc/systemd/system /etc/avahi/services | sort | while read -r file; do
    stat -c '%a %u %F %n' "$file"
    case "$file" in *.env | */nemu.service | */volumes/postgres/*) ;; *) [ ! -f "$file" ] || cksum <"$file" ;; esac
  done
}
id() { curl -s http://127.0.0.1:6368/api/identify | jq -er .controllerId; }
works() { core_id=$(id) && [ -e /fake/daemons ] && finished; }
installed() { jq -r '"\(.channel) \(.platformVersion)"' /opt/nemu/updater/installed-release.json; }

echo "== first start"
new_controller
if first_start && works; then ok "it finishes"; else bad "it finishes" "$(cat /work/log)"; fi
expected=$(home)
case "$2" in cuts:*)
  echo "== a power cut, part ${2#*:}"
  export BASH_ENV=/work/cut.sh
  new_controller
  first_start || true
  commands=$(cat /fake/commands)
  for ((cut = 1 + ${2#*:}; cut <= commands; cut += 4)); do
    new_controller
    if CUT=$cut first_start; then bad "cut before command $cut: it was cut"; fi
    power_returns
    claimed=$(id || true)
    if ! next_start || ! works; then
      bad "cut before command $cut: the next start works" "$(tail -n 20 /work/log)"
    elif [ -n "$claimed" ] && [ "$claimed" != "$core_id" ]; then
      bad "cut before command $cut: the Home that already answered is never erased"
    elif [ "$(home)" != "$expected" ]; then
      bad "cut before command $cut: the next start leaves the same Home" "$(diff <(echo "$expected") <(home))"
    fi
  done
  [ "$failed" -ne 0 ] || ok "before every fourth of the $commands commands"
  exit $failed
  ;;
esac

same "it calls no package manager and nothing else it shouldn't" "" "$(cat /fake/unexpected 2>/dev/null || true)"
same "the files are in their places" "$(sort <<'LIST'
/etc/avahi/services/nemu.service
/etc/systemd/system/nemu-archiver.service
/etc/systemd/system/nemu-logs.service
/etc/systemd/system/nemu-restarter.service
/etc/systemd/system/nemu-updater.service
/opt/nemu/.env
/opt/nemu/.first-start/finished
/opt/nemu/.first-start/installed
/opt/nemu/archiver/nemu-archiver
/opt/nemu/docker-compose.yml
/opt/nemu/log-reader/nemu-logs
/opt/nemu/mosquitto/mosquitto.conf
/opt/nemu/restarter/nemu-restarter
/opt/nemu/updater/host.lock
/opt/nemu/updater/installed-release.json
/opt/nemu/updater/manifests/stable.json
/opt/nemu/updater/release-public-key
/opt/nemu/updater/wrapper
/opt/nemu/volumes/matter/cd-roots/b.der
/opt/nemu/volumes/matter/paa-roots/a.der
/opt/nemu/volumes/postgres/PG_VERSION
/opt/nemu/volumes/postgres/data
/opt/nemu/zigbee2mqtt/configuration.yaml
LIST
)" "$(find /opt/nemu /etc/systemd/system /etc/avahi/services -type f | sort)"
same "the settings are the installer's" "$installer_env" \
  "$(sed -E 's/=[0-9a-f]{48}$/=SECRET/' /opt/nemu/.env | sort)"
same "every secret is another" 5 "$(secrets | cut -d= -f2 | sort -u | wc -l)"
same "only root reads the secrets" "600 0" "$(stat -c '%a %u' /opt/nemu/.env)"
same "the host services are its Release's" "log-reader archiver restarter" \
  "$(cat /opt/nemu/log-reader/nemu-logs; echo -n ' '; cat /opt/nemu/archiver/nemu-archiver; echo -n ' '; cat /opt/nemu/restarter/nemu-restarter)"
same "the host services can run" "755 755 755 755" \
  "$(stat -c %a /opt/nemu/{updater/wrapper,log-reader/nemu-logs,archiver/nemu-archiver,restarter/nemu-restarter} | paste -sd' ')"
same "the host services start now and at every start" "enable --now nemu-logs nemu-archiver nemu-restarter nemu-updater" \
  "$(grep enable /fake/systemctl.log)"
same "the Matter adapter owns its data" "1000 1000" "$(stat -c '%u' /opt/nemu/volumes/matter /opt/nemu/volumes/matter/paa-roots/a.der | paste -sd' ')"
same "the announcement names the Controller" "$core_id" \
  "$(sed -n 's/.*controllerId=\([^<]*\).*/\1/p' /etc/avahi/services/nemu.service)"
same "the unit never starts it again" "/opt/nemu/.first-start/finished" \
  "$(sed -n 's/^ConditionPathExists=!//p' /usr/lib/systemd/system/nemu-first-start.service)"

contents() { home; cat /opt/nemu/.env /etc/avahi/services/nemu.service /opt/nemu/volumes/postgres/data; }
before=$(contents)
rm -f /fake/docker.log /fake/systemctl.log
restart
first_start || bad "a second run succeeds" "$(cat /work/log)"
same "a second run changes nothing" "$before" "$(contents)"
same "a second run starts nothing" "" "$(cat /fake/docker.log /fake/systemctl.log 2>/dev/null || true)"

first_id=$core_id
new_controller
first_start || true
if works && [ "$core_id" != "$first_id" ]; then ok "another Controller has other secrets"; else bad "another Controller has other secrets"; fi

echo "== the size of the drive"
unit=/usr/lib/systemd/system/nemu-first-start.service
# drive BYTES: a new Controller with a drive of this size.
drive() {
  new_controller
  echo "$1" >/fake/drive-bytes
  : >/work/log
}
# refuses WHAT BYTES SIZE
refuses() {
  local status=0
  drive "$2"
  first_start || status=$?
  same "$1: the screen says why, and not that it tries again" \
    "This Controller's drive has $3 GB. Nemu needs at least 32 GB" "$(state)"
  same "$1: nothing of a Home is made or downloaded" "" \
    "$(find /opt/nemu /etc/systemd/system -type f; cat /fake/docker.log /fake/installs 2>/dev/null)"
  same "$1: systemd doesn't start it again" "RestartPreventExitStatus=$status" "$(grep RestartPreventExitStatus $unit)"
}
refuses "a 16 GB drive" 15931539456 16
refuses "one byte too small" $((28 * 1024 * 1024 * 1024 - 1)) 30
if next_start; then bad "the next start of the Controller looks again"; fi
same "the next start of the Controller looks again" \
  "This Controller's drive has 30 GB. Nemu needs at least 32 GB" "$(state)"
# accepts WHAT BYTES
accepts() {
  drive "$2"
  if first_start && works; then ok "$1"; else bad "$1" "$(cat /work/log)"; fi
}
accepts "exactly 28 GiB is enough" $((28 * 1024 * 1024 * 1024))
accepts "a drive sold as 32 GB is enough" 32000000000
accepts "a size that can't be read stops nothing" ""
same "a size that can't be read is in the log" 1 "$(grep -c "Can't tell how large" /work/log || true)"
drive 64000000000
first_start || true
works || true
kept=$core_id
rm -f /opt/nemu/.first-start/installed /opt/nemu/.first-start/finished
echo 15931539456 >/fake/drive-bytes
if next_start && works && [ "$core_id" = "$kept" ]; then
  ok "a Home that is already there stays and starts"
else
  bad "a Home that is already there stays and starts" "$(state)"
fi

echo "== the Release channel"
new_controller
mkdir -p /run/nemu-os
echo canary | tee /run/nemu-os/channel >/fake/channel
first_start || true
same "the setup file can ask for Canary" canary "$(jq -r .channel /opt/nemu/updater/installed-release.json)"
rm -f /opt/nemu/.first-start/installed /opt/nemu/.first-start/finished
restart
if first_start; then ok "a Home on Canary stays there without the file"; else bad "a Home on Canary stays there without the file" "$(tail /work/log)"; fi
new_controller
mkdir -p /run/nemu-os
echo nightly >/run/nemu-os/channel
if first_start; then bad "another channel is refused"; fi
same "another channel is refused" "The setup file asks for an unknown Release channel, trying again" "$(state)"

echo "== waiting"
new_controller
printf '6 000\n7 000\n60 000\n0 503\n0 404\n28 000\n' >/fake/answers
printf '1\n2\n' >/fake/registering
: >/work/log
if first_start && works; then ok "it finishes when the network arrives"; else bad "it finishes when the network arrives" "$(cat /work/log)"; fi
same "it says once what it waits for" "$(cat <<'LIST'
Setting up
Waiting for network
No secure connection to get.nemu.sh: waiting for the clock or the network
get.nemu.sh answered HTTP 503
The stable channel has no Release yet
Waiting for network
Setting up
Waiting to register with Nemu
First start is done
LIST
)" "$(cat /work/log)"

echo "== a failure at each step"
# fails WHAT STATE: the run fails and says STATE. Once mended, the next works.
fails() {
  local said kept
  if first_start; then bad "$1: it fails"; fi
  said=$(state)
  kept=$(secrets 2>/dev/null || true)
  rm -f /fake/broken-{bootstrap,pull,core,systemctl}
  sign stable "$(release)" /work/key.pem
  if ! first_start || ! works; then
    bad "$1: the next run works" "$(tail -n 20 /work/log)"
  elif [ "$(home)" != "$expected" ]; then
    bad "$1: the next run leaves the same Home" "$(diff <(echo "$expected") <(home))"
  elif [ -n "$kept" ] && [ "$kept" != "$(secrets)" ]; then
    bad "$1: the secrets stay"
  else
    same "$1" "$2, trying again" "$said"
  fi
}
new_controller
openssl genpkey -algorithm ed25519 -out /work/other.pem 2>/dev/null
sign stable "$(release)" /work/other.pem
fails "another key signed the Release" "The stable Release is not signed by Nemu"
new_controller
sed -i 's/0\.1\.0/0.1.1/' /fake/stable.json
fails "the Release was changed" "The stable Release is not signed by Nemu"
new_controller
echo '<html>Sign in to this network</html>' >/fake/stable.json
fails "a page came back" "The stable Release is not signed by Nemu"
for program in updater log-reader archiver restarter; do
  new_controller
  sign stable "$(release | jq -c --arg program "$program" \
    'if $program == "updater" then .updater = {} else .stackFiles |= map(select(.path | startswith($program) | not)) end')" /work/key.pem
  fails "the Release has no $program" "The stable Release is incomplete"
done
new_controller
touch /fake/broken-bootstrap
fails "the Updater fails" "The Updater could not install the stable Release"
new_controller
touch /fake/broken-pull
fails "the service images don't download" "Could not download Nemu's services"
new_controller
touch /fake/broken-core
fails "Core never answers" "Nemu's services did not start"
new_controller
touch /fake/broken-systemctl
fails "systemd refuses" "Setting up failed"

echo "== PostgreSQL's container dies before it makes the database"
new_controller
touch /fake/database-dies
fails "first start makes the Home data again" "PostgreSQL could not make its database"

echo "== a failed download, with the power on"
new_controller
touch /fake/broken-pull
first_start || true
rm -f /fake/broken-pull
next_start || true
if works && ! grep -q prune /fake/docker.log; then ok "it goes on with what it has"; else bad "it goes on with what it has" "$(cat /fake/docker.log)"; fi

echo "== a bad Release, then a fixed one"
# fixed WHAT CHANNEL: the next run after a bad 0.1.0 installs 0.1.1, and
# Mosquitto runs on its settings.
fixed() {
  sign "$2" "$(release 0.1.1)" /work/key.pem
  next_start || true
  if works; then same "$1" "$2 0.1.1, # 0.1.1" "$(installed), $(cat /fake/mosquitto)"; else bad "$1" "$(tail -n 5 /work/log)"; fi
  sign "$2" "$(release)" /work/key.pem
}
new_controller
echo "# 0.1.0" >/fake/bad-pull
if first_start; then bad "its images can't be downloaded: it fails"; fi
fixed "its images can't be downloaded" stable
new_controller
mkdir -p /run/nemu-os
echo canary | tee /run/nemu-os/channel >/fake/channel
echo "# 0.1.0" >/fake/bad-core
if first_start || next_start; then bad "its Core never answers: it fails"; fi
same "it is installed once, however often it fails" "0.1.0" "$(cat /fake/installs)"
fixed "its Core never answers, on Canary" canary

echo "== a slow Core that is claimed after first start gave up"
new_controller
touch /fake/broken-core
if first_start; then bad "Core did not answer"; fi
rm /fake/broken-core
kept=$(id)
touch /fake/broken-core /fake/slow-core
next_start || true
works || true
same "its Home is never erased" "$kept" "$core_id"
new_controller
touch /fake/broken-core
if first_start; then bad "Core did not answer"; fi
rm /fake/broken-core
sign stable "$(release 0.1.1)" /work/key.pem
next_start || true
works || true
same "a Home that answers keeps its Release" "stable 0.1.0" "$(installed)"
sign stable "$(release)" /work/key.pem
new_controller
touch /fake/broken-core
if first_start; then bad "Core did not answer"; fi
rm /fake/broken-core
sign stable "$(release 0.1.1)" /work/key.pem
power_returns
seq 20 >/fake/booting
: >/fake/docker.log
next_start || true
works || true
same "so does one that is still starting after a power cut" "stable 0.1.0, 0 taken down" \
  "$(installed), $(grep -c ' down ' /fake/docker.log) taken down"
sign stable "$(release)" /work/key.pem

echo "== a key that was already there"
new_controller
mkdir -p /opt/nemu/updater
cp /work/release-public-key /opt/nemu/updater/
openssl rand -base64 32 >$carried/release-public-key
if first_start && works; then ok "the image's key doesn't replace the Home's"; else bad "the image's key doesn't replace the Home's" "$(tail /work/log)"; fi
cp /work/release-public-key $carried/release-public-key

echo "== Home data that first start didn't make"
new_controller
first_start || true
works || true
kept=$core_id
rm -f /opt/nemu/.first-start/installed /opt/nemu/.first-start/finished
touch /fake/broken-core
sign stable "$(release 0.1.1)" /work/key.pem
restart
if first_start; then bad "Core did not answer"; fi
rm -f /fake/broken-core
next_start || true
works || true
same "it is never erased" "$kept" "$core_id"
same "its Release stays" "stable 0.1.0" "$(installed)"
sign stable "$(release)" /work/key.pem

echo "== a power cut"
new_controller
touch /fake/cut-pull
if first_start; then bad "the power was cut while the images downloaded"; fi
[ -e /fake/was-cut ] || bad "the power was cut while the images downloaded"
power_returns
restart
if first_start && works && [ "$(home)" = "$expected" ]; then
  ok "while the images download"
else
  bad "while the images download" "$(tail -n 5 /work/log)"
fi
new_controller
touch /fake/cut-database
if first_start; then bad "the power was cut while PostgreSQL made its database"; fi
if [ ! -e /fake/was-cut ] || database works; then bad "the database is half made"; fi
power_returns
restart
if first_start && works && [ "$(home)" = "$expected" ]; then
  ok "while PostgreSQL makes its database"
else
  bad "while PostgreSQL makes its database" "$(tail /work/log)"
fi

echo "== the screen"
stub() { printf '#!/bin/bash\n%s\n' "$2" >"/stubs/$1"; chmod +x "/stubs/$1"; }
stub ip "[ -e /fake/address ] || exit 2; echo '[{\"prefsrc\":\"192.0.2.7\"}]'"
screen() {
  stub sleep 'kill "$PPID"'
  same "$3" "$1|Address: $2|$3|" \
    "$(/usr/lib/nemu-os/screen 2>/dev/null | sed 's/\x1b\[[0-9?]*[A-Za-z]//g' | grep . | tr '\n' '|')"
  stub sleep ''
}
new_controller
screen "Nemu Controller" "none yet" "Setting up"
mkdir -p /run/nemu-os
echo "Waiting for network" >/run/nemu-os/first-start
screen "Nemu Controller" "none yet" "Waiting for network"
touch /fake/address
echo "Could not download Nemu's services, trying again" >/run/nemu-os/first-start
screen "Nemu Controller" "192.0.2.7" "Could not download Nemu's services, trying again"
first_start || true
screen "Nemu Controller: Home" "192.0.2.7" "Ready to claim at app.nemu.sh"
rm /fake/address
screen "Nemu Controller: Home" "none yet" "Waiting for network"
touch /fake/address
touch /fake/claimed
screen "Nemu Controller: Home" "192.0.2.7" "Running"
rm -f /fake/core
stub cut 'echo 30'
screen "Nemu Controller" "192.0.2.7" "Starting"
stub cut 'echo 900'
screen "Nemu Controller" "192.0.2.7" "Nemu is not answering"

exit $failed
