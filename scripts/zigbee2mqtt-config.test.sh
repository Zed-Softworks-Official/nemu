#!/usr/bin/env bash
# Checks that a Zigbee2MQTT image accepts the configuration the installer seeds
# (NEM-594). Zigbee2MQTT refuses to start when its schema rejects the file.
# publish-release.yml runs this on the digest a Release is about to pin.
#
# Usage: scripts/zigbee2mqtt-config.test.sh [image]

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:-koenkk/zigbee2mqtt}"
seeded="$root/infra/prod/zigbee2mqtt/configuration.yaml"

cmp "$seeded" "$root/apps/web/public/zigbee2mqtt/configuration.yaml"

data="$(mktemp -d)"
trap 'rm -rf "$data"' EXIT
chmod 755 "$data"
cp "$seeded" "$data/"

docker run --rm --network none -v "$data:/app/data:ro" --entrypoint node "$image" -e '
  const errors = require("/app/dist/util/settings.js").validate()
  for (const error of errors) console.error(`not ok - ${error}`)
  process.exit(errors.length === 0 ? 0 : 1)
'
echo "ok - $image accepts the seeded configuration"
