#!/usr/bin/env bash
# Runs the Diesel CLI against the schema and migrations in platform/db.
# Diesel reads DATABASE_URL from a .env in its working directory or above,
# and Core's .env sits here in platform/core, so take DATABASE_URL from it
# when the environment doesn't set one.
#
# Usage: scripts/diesel.sh <diesel arguments...>

set -euo pipefail

core_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ -z "${DATABASE_URL:-}" ] && [ -f "$core_dir/.env" ]; then
  url="$(grep -E '^[[:space:]]*(export[[:space:]]+)?DATABASE_URL=' "$core_dir/.env" | tail -n 1 | sed -E 's/^[^=]*=//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')"
  if [ -n "$url" ]; then
    export DATABASE_URL="$url"
  fi
fi

cd "$core_dir/../db"
exec diesel "$@"
