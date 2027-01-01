#!/usr/bin/env bash
# What the guest reaches at 10.0.2.2: the files of out/vm/ on port 8000, and
# convex.py under the name of Nemu's Convex. The guest's only network cable
# ends in this container and it resolves names through it, so no test
# Controller can register with the real one.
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
  --filter-AAAA --address=/convex.site/10.0.2.2 --address=/convex.cloud/10.0.2.2

# A QEMU without a machine joins the cable, TCP port 5555, to a router.
qemu-system-aarch64 -machine none -nodefaults -display none -daemonize \
  -netdev user,id=router -netdev hubport,id=port1,hubid=0,netdev=router \
  -netdev stream,id=cable,server=on,addr.type=inet,addr.host=0.0.0.0,addr.port=5555 \
  -netdev hubport,id=port2,hubid=0,netdev=cable

touch ready
exec python3 -m http.server --bind 127.0.0.1 --directory /out 8000
