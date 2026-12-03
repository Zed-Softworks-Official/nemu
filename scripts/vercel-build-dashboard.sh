#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# The web build pushes Convex functions; the dashboard builds against NEXT_PUBLIC_CONVEX_URL.
cd "$ROOT"
turbo run build --filter=@nemu/dashboard
