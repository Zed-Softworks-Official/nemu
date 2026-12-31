#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
grep -rlE '^#!/(usr/)?bin/(env )?bash|^# shellcheck shell=' . --exclude-dir={out,build,.generated,.rugix} |
  xargs docker run --rm -v "$PWD:/mnt:ro" -w /mnt koalaman/shellcheck:v0.11.0 --severity=warning
