#!/usr/bin/env bash
# Drives the Nemu OS proof (NEM-570) over SSH.
set -euo pipefail
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: ./proof.sh [OPTIONS] COMMAND

  status                    print the active slot, version and trial state
  install BUNDLE            install a bundle, restart, wait for the outcome
  repeat BUNDLE N           the same N times, logging the slot before and after
  cut write BUNDLE [%]      say when to cut the power during the slot write,
                            at the given or a random percentage of the bundle
  cut trial BUNDLE [S]      the same during a trial start, S seconds after the
                            restart begins (random up to --trial-span)
  cut confirm BUNDLE        the same during a confirm, which is repeated for a
                            minute so that a hand can hit it
  bluetoothd on|off         switch bluetoothd, also for later restarts
  collect                   save journal, engine status, sizes, start times and
                            idle memory with a summary to results/<time>/

Options:
  --host HOST         [root@nemu.local]
  --port PORT         [22]
  --identity FILE     SSH private key
  --timeout SECONDS   how long to wait for a Controller that restarts [1800]
  --trial-span S      longest random delay of `cut trial` [60]
  --cut-with COMMAND  run this in place of asking a person to cut the power and
                      turn it on again, for a smart plug or a VM

Every install and cut appends a line to results/runs.tsv. A bundle whose name
ends in -b must end in the other slot, any other in the slot it started from.
EOF
}

host=root@nemu.local port=22 identity=() timeout=1800 trial_span=60 cut_with=''
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host=$2; shift 2 ;;
    --port) port=$2; shift 2 ;;
    --identity) identity=(-o IdentitiesOnly=yes -i "$2"); shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
    --trial-span) trial_span=$2; shift 2 ;;
    --cut-with) cut_with=$2; shift 2 ;;
    -h | --help) usage; exit ;;
    -*) usage >&2; exit 2 ;;
    *) break ;;
  esac
done

mkdir -p results
log=results/runs.tsv
[ -s "$log" ] || printf 'time\trun\tbundle\tpoint\tslot before\tversion before\tslot after\tversion after\tseconds\tresult\n' >"$log"

die() { echo "error: $*" >&2; exit 1; }

remote() {
  # The proof makes a new host key per flash, so this keeps its own list.
  ssh -p "$port" ${identity[@]+"${identity[@]}"} \
    -o UserKnownHostsFile=results/known_hosts -o StrictHostKeyChecking=accept-new \
    -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=5 -o ServerAliveCountMax=6 \
    -o LogLevel=ERROR "$host" "$@"
}

# "boot-id slot version trial-state"
state() {
  # shellcheck disable=SC2016
  remote '. /usr/lib/nemu-os/trial.sh
    echo "$(cat /proc/sys/kernel/random/boot_id) $(active_slot) $(jq -r .osVersion /etc/nemu-os/release.json) $(trial_state)"' </dev/null
}

# Waits for a start other than $1 that is settled: not a trial any more.
settled() {
  local old=$1 end=$((SECONDS + timeout)) boot slot version trial shown=''
  while [ $SECONDS -lt $end ]; do
    if read -r boot slot version trial < <(state 2>/dev/null) && [ "$boot" != "$old" ]; then
      [ "$shown" = "$boot" ] || echo "started: slot $slot, version $version, $trial" >&2
      shown=$boot
      if [ "$trial" = confirmed ]; then
        echo "$boot $slot $version"
        return
      fi
    fi
    sleep 5
  done
  return 1
}

# write_bundle BUNDLE [PERCENT]: into the other slot, without restarting. With
# a percentage it calls cut_power once that much of the bundle has been sent, if
# the Controller is still writing it.
write_bundle() {
  local bundle=$1 hash bytes
  hash=$(cat "$bundle-hash")
  if [ -z "${2:-}" ]; then
    remote "rugix-ctrl update install - --bundle-hash $hash --reboot no" <"$bundle"
    return
  fi
  bytes=$(($(wc -c <"$bundle") * $2 / 100))
  {
    head -c "$bytes" "$bundle"
    remote 'pgrep -f "^rugix-ctrl update install"' </dev/null >/dev/null || exit 1
    touch results/.cut
    cut_power >&2
    tail -c "+$((bytes + 1))" "$bundle"
  } | remote "rugix-ctrl update install - --bundle-hash $hash --reboot no"
}

restart_into_trial() {
  remote "rugix-ctrl system reboot --spare" </dev/null || true
}

cut_power() {
  if [ -n "$cut_with" ]; then
    bash -c "$cut_with"
  else
    printf '\n\a*** CUT THE POWER NOW, wait 10 seconds, then turn it on again ***\n\n'
  fi
}

# Without this, an answer from before the cut would count as the outcome.
wait_for_power() {
  [ -n "$cut_with" ] || read -r -p 'Press Enter once the power is on again. ' </dev/tty
}

# How often a repeated confirm ran to its end instead of being cut.
uncut_confirms() { remote 'grep -c "repeated the confirm" /run/rugix/state/nemu-proof/events.log || true' </dev/null; }

# Ends a run: its line in the log, then the exit status. Uses run's variables.
finish() {
  local result=$1
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%FT%TZ)" "$kind" "$(basename "$bundle")" \
    "${point:--}" "$slot" "$version" "$after_slot" "$after_version" $((SECONDS - start)) "$result" |
    tee -a "$log"
  [ "$result" = ok ] || die "$result after $kind of $(basename "$bundle"); see README.md, When a run fails"
}

# run KIND BUNDLE [POINT]
run() {
  local kind=$1 bundle=$2 point=${3:-} start=$SECONDS
  local boot slot version trial after_slot='-' after_version='-' result expected late='' uncut seen events
  [ -s "$bundle" ] && [ -s "$bundle-hash" ] || die "$bundle or $bundle-hash is missing"
  read -r boot slot version trial < <(state) || die "$host does not answer"
  [ "$trial" = confirmed ] || die "the Controller is in a $trial start; wait until it is confirmed"
  echo "before: slot $slot, version $version"
  seen=$(remote 'wc -l </run/rugix/state/nemu-proof/events.log' </dev/null)

  case "$kind" in
    install)
      write_bundle "$bundle" || finish "NOT WRITTEN"
      restart_into_trial
      ;;
    write)
      # The connection dies with the power. If it doesn't, the bundle was
      # written before the cut. If it dies before the cut, nothing was tested.
      rm -f results/.cut
      if write_bundle "$bundle" "$point"; then late=1; fi
      [ -e results/.cut ] || finish "NOT WRITTEN"
      wait_for_power
      ;;
    trial)
      write_bundle "$bundle" || finish "NOT WRITTEN"
      restart_into_trial
      sleep "$point"
      cut_power
      wait_for_power
      ;;
    confirm)
      uncut=$(uncut_confirms)
      write_bundle "$bundle" || finish "NOT WRITTEN"
      remote 'echo 60 >/run/rugix/state/nemu-proof/stretch-confirm; sync' </dev/null
      restart_into_trial
      echo "waiting for the confirm"
      until remote test -e /run/nemu-proof/confirming </dev/null 2>/dev/null; do
        [ $((SECONDS - start)) -lt "$timeout" ] || die "the confirm never began"
        sleep 1
      done
      # From here on, a start other than the trial that is running counts.
      read -r boot _ < <(state)
      sleep "$point"
      cut_power
      wait_for_power
      ;;
  esac

  case "$kind:$bundle" in
    install:*-b.rugixb) expected=other ;;
    # A trial that was cut is over: the next start is the old slot again.
    install:* | write:* | trial:*) expected=same ;;
    # Either slot is right: the cut may land before or after the confirm.
    *) expected=any ;;
  esac
  if read -r boot after_slot after_version < <(settled "$boot"); then
    if [ "$after_slot" = "$slot" ]; then result=same; else result=other; fi
    if [ $expected = any ] || [ $expected = $result ]; then result="ok"; else result="WRONG SLOT"; fi
    events=$(remote "tail -n +$((seen + 1)) /run/rugix/state/nemu-proof/events.log" </dev/null || true)
    echo "$events"
    # With the other restarts out of the way, only the guard may end this one.
    case "$kind:$bundle" in
      install:*-hang.rugixb) grep -q 'guard restarts' <<<"$events" || result="NOT BY THE GUARD" ;;
    esac
    # The trial ended by itself, so the cut came later, or never.
    if [ "$kind" = trial ] && grep -qE ' confirmed$|not healthy after|guard restarts' <<<"$events"; then late=1; fi
    if [ "$kind" = confirm ] && [ "$(uncut_confirms)" != "$uncut" ]; then late=1; fi
    if [ -n "$late" ]; then result="CUT TOO LATE"; fi
  else
    result="NO ANSWER"
  fi
  finish "$result"
}

collect() {
  local dir
  dir=results/$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$dir"
  save() { remote "$2" </dev/null >"$dir/$1" 2>&1 || echo "could not collect $1" >&2; }
  save system.json 'rugix-ctrl system info --json'
  save release.json 'cat /etc/nemu-os/release.json'
  save events.log 'cat /run/rugix/state/nemu-proof/events.log'
  save journal.txt 'journalctl --no-pager -o short-iso'
  save docker.txt 'docker version; docker info; docker ps -a'
  save images.txt 'docker system df; docker images'
  save memory.txt 'free -m'
  save disk.txt 'df -h; lsblk -b -o NAME,SIZE,FSTYPE,PARTUUID,MOUNTPOINTS'
  save start.txt 'systemd-analyze time; systemd-analyze blame --no-pager | head -30; systemctl --failed --no-pager'
  # On a Raspberry Pi: boot loader version, reset reason and trial flag.
  save bootloader.txt 'cd /proc/device-tree/chosen/bootloader && for f in *; do echo "$f: $(od -An -c "$f" | tr -d " \n")"; done; wdctl; journalctl -b -k -g watchdog --no-pager'
  save hardware.txt 'uname -a; tr -d "\0" 2>/dev/null </proc/device-tree/model || echo -n unknown; echo; cat /proc/cmdline; lsusb 2>/dev/null; ls -l /dev/watchdog* /dev/serial/by-id 2>/dev/null; systemctl is-active bluetooth || true'
  gzip -f "$dir/journal.txt"
  cp "$log" "$dir/runs.tsv"
  {
    echo "# Nemu OS proof, $(date -u +'%F %T') UTC"
    echo
    echo "- Machine: $(sed -n 2p "$dir/hardware.txt")"
    echo "- Running: \`$(cat "$dir/release.json")\`"
    echo "- Slot: $(state | awk '{ print $2 ", " $4 }')"
    echo "- Start: $(head -1 "$dir/start.txt")"
    echo "- Core answered: $(grep ' healthy$' "$dir/events.log" | tail -1 | sed -E 's/.* up=([0-9]+s).*/\1 after the kernel started/')"
    echo "- Memory in use: $(awk '/^Mem/ { print $3 " MiB of " $2 " MiB, " $7 " MiB available" }' "$dir/memory.txt")"
    echo "- bluetoothd: $(tail -1 "$dir/hardware.txt")"
    echo
    echo "## Artefacts"
    echo
    cat out/pi5/report.md 2>/dev/null || echo "Not in out/pi5."
    echo
    echo "## Runs"
    echo
    awk -F'\t' '{ printf "|"; for (i = 1; i <= NF; i++) printf " %s |", $i; print "" }
      NR == 1 { printf "|"; for (i = 1; i <= NF; i++) printf "---|"; print "" }' "$log"
    echo
    echo "## Engine images"
    echo
    sed 's/^/    /' "$dir/images.txt"
  } >"$dir/summary.md"
  cat "$dir/summary.md"
  echo
  echo "Saved to $dir. The journal can hold the claim code and names of devices, so read it before you share it."
}

case "${1:-}:$#" in
  status:1)
    read -r _ slot version trial < <(state) || die "$host does not answer"
    echo "slot:    $slot"
    echo "version: $version"
    echo "state:   $trial"
    ;;
  install:2) run install "$2" ;;
  repeat:3)
    for ((i = 1; i <= $3; i++)); do
      echo "== $i of $3"
      run install "$2"
    done
    ;;
  cut:3 | cut:4)
    # Another bundle would fall back without a cut too.
    [[ "$3" = *-b.rugixb ]] || die "cut the power on nemu-os-b.rugixb, not on $(basename "$3")"
    case "$2" in
      write) run write "$3" "${4:-$((RANDOM % 95 + 2))}" ;;
      trial) run trial "$3" "${4:-$((RANDOM % trial_span + 1))}" ;;
      confirm) run confirm "$3" "${4:-$((RANDOM % 40 + 1))}" ;;
      *) usage >&2; exit 2 ;;
    esac
    ;;
  bluetoothd:2)
    # A mask is a link in /etc/systemd/system, which both slots share.
    case "$2" in
      off) remote 'systemctl mask --now bluetooth.service; systemctl is-active bluetooth.service || true' </dev/null ;;
      on) remote 'systemctl unmask bluetooth.service && systemctl start bluetooth.service && systemctl is-active bluetooth.service' </dev/null ;;
      *) usage >&2; exit 2 ;;
    esac
    ;;
  collect:1) collect ;;
  *) usage >&2; exit 2 ;;
esac
