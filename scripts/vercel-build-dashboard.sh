#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Dashboard production has no deploy key and keeps NEXT_PUBLIC_CONVEX_URL.
# Canary publishes the long-lived Canary Convex (ADR-0045) and bakes in its URL.
if [ -n "${CONVEX_DEPLOY_KEY:-}" ] && { [ "${VERCEL_ENV:-}" = "production" ] || [ "${VERCEL_TARGET_ENV:-}" = "canary" ]; }; then
    CHECK_BUILD_ENVIRONMENT=enable
    if [ "${VERCEL_TARGET_ENV:-}" = "canary" ]; then
        CHECK_BUILD_ENVIRONMENT=disable
    fi
    pnpm --filter @nemu/cloud exec convex deploy \
        --check-build-environment "$CHECK_BUILD_ENVIRONMENT" \
        --cmd-url-env-var-name NEXT_PUBLIC_CONVEX_URL \
        --cmd "cd \"$ROOT\" && turbo run build --filter=@nemu/dashboard"
else
    cd "$ROOT"
    turbo run build --filter=@nemu/dashboard
fi
