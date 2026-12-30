# Sourced by trial-guard, trial-confirm and boot-log.
# shellcheck shell=bash

# shellcheck source=/dev/null
. /etc/nemu-os/trial.env

# On the data partition, so it survives restarts and slot switches.
STATE=/run/rugix/state/nemu-proof
mkdir -p "$STATE"

boot_info() { rugix-ctrl system info --json 2>/dev/null | jq -r ".boot.$1 // empty"; }
active_slot() { boot_info activeGroup; }

# "trial", "confirmed" or "unknown". A trial start runs a slot that is not the
# one the boot loader starts by default.
trial_state() {
  local active default
  active=$(active_slot) || true
  default=$(boot_info defaultGroup) || true
  if [ -z "$active" ] || [ -z "$default" ]; then
    echo unknown
  elif [ "$active" = "$default" ]; then
    echo confirmed
  else
    echo trial
  fi
}

uptime_s() { cut -d. -f1 /proc/uptime; }

# One line per event, kept across restarts and flushed before it returns.
record() {
  printf '%s boot=%s up=%ss version=%s variant=%s slot=%s %s\n' \
    "$(date -u +%FT%TZ)" "$(cut -c1-8 /proc/sys/kernel/random/boot_id)" "$(uptime_s)" \
    "$(jq -r .osVersion /etc/nemu-os/release.json)" \
    "$(jq -r .variant /etc/nemu-os/release.json)" \
    "$(active_slot)" \
    "$*" >>"$STATE/events.log"
  sync "$STATE/events.log"
  echo "$*"
}
