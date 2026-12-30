#!/usr/bin/env bash
# Runs ShellCheck over every script of the proof.
set -euo pipefail
cd "$(dirname "$0")/../.."
grep -rlE '^#!/(usr/)?bin/(env )?bash|^# shellcheck shell=' infra/nemu-os-proof \
  --exclude-dir={out,build,results,.generated,.rugix} |
  xargs docker run --rm -v "$PWD:/mnt:ro" koalaman/shellcheck:v0.11.0 --severity=warning
