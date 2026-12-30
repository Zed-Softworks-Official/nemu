#!/bin/bash
set -euo pipefail
apt-get update -q
apt-get install -y -q /var/cache/nemu-debs/*.deb
rm -rf /var/cache/nemu-debs
