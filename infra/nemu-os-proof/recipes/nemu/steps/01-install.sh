#!/bin/bash
set -euo pipefail
chmod 0755 /usr/lib/nemu-os/{boot-log,first-start,trial-confirm,trial-guard}
systemctl enable \
  nemu-boot-log.service nemu-first-start.service \
  nemu-trial-confirm.service nemu-trial-guard.service
