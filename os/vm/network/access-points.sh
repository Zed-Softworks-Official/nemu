#!/usr/bin/env bash
# Four Wi-Fi networks on the simulated radios phy1 to phy4, which
# network-test.sh moves into this container: one with a password, one without,
# a hidden one and one for an enterprise. The first two give addresses.
# "docker exec ... password NEW" changes the password of the first.
set -euo pipefail

# interface N: the network interface of the radio phyN, once it is here.
interface() {
  until iw dev | awk -v radio="phy#$1" '$0 == radio { mine = 1; next } /^phy/ { mine = 0 } mine && $1 == "Interface" { print $2 }' |
    grep .; do sleep 0.2; done
}
# network N SSID [LINE...]
network() {
  local number=$1 ssid=$2
  shift 2
  {
    printf 'interface=%s\nssid=%s\nhw_mode=g\nchannel=6\n' "$(interface "$number")" "$ssid"
    printf '%s\n' "$@"
  } >"/$number.conf"
}
with_password() { network 1 NemuHome wpa=2 wpa_key_mgmt=WPA-PSK rsn_pairwise=CCMP "wpa_passphrase=$1"; }
start() { hostapd -B -P "/$1.pid" -f "/$1.log" "/$1.conf"; }

if [ "${1:-}" = password ]; then
  kill "$(cat /1.pid)"
  while [ -e /1.pid ]; do sleep 0.1; done
  with_password "$2"
  start 1
  exit
fi

with_password "$PASSWORD"
network 2 NemuGuests
network 3 NemuHidden ignore_broadcast_ssid=1
network 4 NemuOffice wpa=2 wpa_key_mgmt=WPA-EAP rsn_pairwise=CCMP ieee8021x=1 \
  own_ip_addr=127.0.0.1 auth_server_addr=127.0.0.1 auth_server_shared_secret=none
ip link set lo up
for number in 1 2; do
  ip address add "192.168.7$number.1/24" dev "$(interface "$number")"
done
for number in 1 2 3 4; do start "$number"; done
touch /ready
exec dnsmasq --keep-in-foreground --port=0 --dhcp-option=3 \
  --dhcp-range=192.168.71.50,192.168.71.99,1h --dhcp-range=192.168.72.50,192.168.72.99,1h
