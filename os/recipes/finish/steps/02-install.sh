#!/bin/bash
set -euo pipefail
apt-get clean
rm -rf /var/lib/apt/lists/* /var/log/*.log /var/log/apt /usr/share/man
# The licences ask for their copyright files to stay.
find /usr/share/doc -type f ! -name copyright -delete
find /usr/share/doc -xtype l -delete
find /usr/share/doc -type d -empty -delete
