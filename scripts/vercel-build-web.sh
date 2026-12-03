#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Keep get.nemu.sh static install assets in sync with repo sources.
PUBLIC_DIR="$ROOT/apps/web/public"
mkdir -p "$PUBLIC_DIR/zigbee2mqtt"
cp "$ROOT/scripts/install.sh" "$PUBLIC_DIR/install.sh"
cp "$ROOT/scripts/fetch-matter-roots.sh" "$PUBLIC_DIR/fetch-matter-roots.sh"
cp "$ROOT/scripts/matter-roots.sha256" "$PUBLIC_DIR/matter-roots.sha256"
cp "$ROOT/infra/prod/zigbee2mqtt/configuration.yaml" "$PUBLIC_DIR/zigbee2mqtt/configuration.yaml"
chmod +x "$PUBLIC_DIR/install.sh"

# Production publishes the production Convex deployment. Canary publishes the
# long-lived Canary Convex (ADR-0045). Other previews keep the shared URL.
if [ -n "${CONVEX_DEPLOY_KEY:-}" ] && { [ "${VERCEL_ENV:-}" = "production" ] || [ "${VERCEL_TARGET_ENV:-}" = "canary" ]; }; then
    CHECK_BUILD_ENVIRONMENT=enable
    if [ "${VERCEL_TARGET_ENV:-}" = "canary" ]; then
        CHECK_BUILD_ENVIRONMENT=disable
    fi
    pnpm --filter @nemu/cloud exec convex deploy \
        --check-build-environment "$CHECK_BUILD_ENVIRONMENT" \
        --cmd-url-env-var-name NEXT_PUBLIC_CONVEX_URL \
        --cmd "cd \"$ROOT\" && turbo run build --filter=@nemu/web"
else
    cd "$ROOT"
    turbo run build --filter=@nemu/web
fi
