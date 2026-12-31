#!/usr/bin/env bash
# What the guest reaches at 10.0.2.2: the files of out/vm/ on port 8000, and
# convex.py under the name of Nemu's Convex. The guest resolves names through
# this container, so no test Controller can register with the real one.
set -euo pipefail

mkdir /convex
cd /convex
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 2 \
  -subj '/CN=Nemu OS test' -keyout ca.key -out ca.pem 2>/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 2 \
  -CA ca.pem -CAkey ca.key -subj '/CN=*.convex.site' -addext 'subjectAltName=DNS:*.convex.site' \
  -addext 'basicConstraints=critical,CA:FALSE' -keyout site.key -out site.pem 2>/dev/null
python3 /src/convex.py site.pem site.key >calls.log 2>&1 &

cp /etc/resolv.conf upstream.conf
echo nameserver 127.0.0.1 >/etc/resolv.conf
dnsmasq --user=root --resolv-file=/convex/upstream.conf --no-hosts --listen-address=127.0.0.1 --bind-interfaces \
  --address=/convex.site/10.0.2.2 --address=/convex.cloud/10.0.2.2

exec python3 -m http.server --bind 127.0.0.1 --directory /out 8000
