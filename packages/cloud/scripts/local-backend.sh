#!/usr/bin/env bash
# Starts or stops a self-hosted Convex backend in Docker with this package's
# functions pushed to it, for checks that need a real deployment rather than
# convex-test (Controller session JWT claims, HTTP routes, crons).
# `convex dev --local` is deprecated, and anonymous mode can't create a
# deployment with Convex CLI 1.51 (NEM-494).
#
# Usage: local-backend.sh start   start it if needed, then push the functions
#        local-backend.sh stop    remove it and everything it stored
#        local-backend.sh env     print the variables that reach it
#
# The functions are pushed from a copy outside the repository, with a
# throwaway Controller JWT key pair in place of the committed JWKS, so the
# backend can issue Controller sessions it accepts. Nothing tracked changes.
set -euo pipefail

image="ghcr.io/convex/convex-backend:4133a70fbe1fb3565c51e806a362d3c11a4afed4"
container="${NEMU_CONVEX_LOCAL_CONTAINER:-nemu-convex-local}"
api_port="${NEMU_CONVEX_LOCAL_PORT:-3210}"
site_port="${NEMU_CONVEX_LOCAL_SITE_PORT:-3211}"
state="${NEMU_CONVEX_LOCAL_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/nemu/convex-local}"
package="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
env_file="${state}/env"

usage() {
    sed -n '8,10p' "${BASH_SOURCE[0]}" | sed 's/^# //' >&2
    exit 2
}

running() {
    [[ "$(docker inspect -f '{{.State.Running}}' "${container}" 2>/dev/null)" == "true" ]]
}

start_backend() {
    if running; then
        return
    fi
    docker rm -f "${container}" >/dev/null 2>&1 || true
    docker run -d --name "${container}" --label nemu.convex-local \
        -p "127.0.0.1:${api_port}:3210" -p "127.0.0.1:${site_port}:3211" \
        -e "CONVEX_CLOUD_ORIGIN=http://127.0.0.1:${api_port}" \
        -e "CONVEX_SITE_ORIGIN=http://127.0.0.1:${site_port}" \
        "${image}" >/dev/null
    local attempt
    for ((attempt = 0; attempt < 60; attempt++)); do
        if curl -fs "http://127.0.0.1:${api_port}/version" >/dev/null 2>&1; then
            return
        fi
        sleep 1
    done
    echo "the Convex backend in ${container} did not start" >&2
    docker logs "${container}" >&2 || true
    exit 1
}

# The admin key and the secrets the deployment holds, once per container.
write_env() {
    if [[ -f "${env_file}" ]] && grep -q "^# ${container_id}$" "${env_file}"; then
        return
    fi
    mkdir -p "${state}"
    chmod 700 "${state}"
    local admin_key webhook_secret
    admin_key="$(docker exec "${container}" ./generate_admin_key.sh | tail -n 1)"
    webhook_secret="whsec_$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
    (
        umask 077
        cat >"${env_file}" <<EOF
# ${container_id}
CONVEX_SELF_HOSTED_URL='http://127.0.0.1:${api_port}'
CONVEX_SELF_HOSTED_ADMIN_KEY='${admin_key}'
CONVEX_SITE_URL='http://127.0.0.1:${site_port}'
CLERK_WEBHOOK_SECRET='${webhook_secret}'
EOF
    )
    rm -f "${state}/controller.jwt.pem"
}

# A throwaway Controller JWT key pair: its JWKS goes into the copy, its
# private key onto the deployment.
write_jwt_keys() {
    if [[ -f "${state}/controller.jwt.pem" ]]; then
        return
    fi
    (
        cd "${package}"
        umask 077
        node --input-type=module - "${state}" <<'EOF'
import { writeFileSync } from 'node:fs'
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose'

const state = process.argv[2]
const { privateKey, publicKey } = await generateKeyPair('ES256', {
    extractable: true,
})
const jwk = await exportJWK(publicKey)
Object.assign(jwk, { kid: 'nemu-controller-local', use: 'sig', alg: 'ES256' })
writeFileSync(`${state}/controller.jwks.json`, `${JSON.stringify({ keys: [jwk] })}\n`)
writeFileSync(`${state}/controller.jwt.pem`, await exportPKCS8(privateKey))
EOF
    )
}

copy_functions() {
    local copy="${state}/package"
    rm -rf "${copy}"
    mkdir -p "${copy}"
    cp "${package}/package.json" "${package}/convex.json" "${package}/tsconfig.json" "${copy}/"
    cp -R "${package}/src" "${copy}/src"
    find "${copy}/src" -name '*.test.ts' -delete
    cp "${state}/controller.jwks.json" "${copy}/src/lib/controller.jwks.json"
    ln -s "${package}/node_modules" "${copy}/node_modules"
}

convex() {
    (
        cd "${state}/package"
        set -a
        # shellcheck source=/dev/null
        source "${env_file}"
        set +a
        node_modules/.bin/convex "$@"
    )
}

start() {
    command -v docker >/dev/null || {
        echo "missing required command: docker" >&2
        exit 1
    }
    start_backend
    container_id="$(docker inspect -f '{{.Id}}' "${container}")"
    write_env
    write_jwt_keys
    copy_functions
    # shellcheck source=/dev/null
    webhook_secret="$(source "${env_file}" && echo "${CLERK_WEBHOOK_SECRET}")"
    convex env set CLERK_JWT_ISSUER_DOMAIN \
        "${NEMU_CLERK_JWT_ISSUER_DOMAIN:-https://clerk.local.invalid}" >/dev/null
    convex env set CLERK_WEBHOOK_SECRET "${webhook_secret}" >/dev/null
    convex env set CONTROLLER_JWT_PRIVATE_KEY <"${state}/controller.jwt.pem" >/dev/null
    convex deploy --yes
    echo
    echo "Convex backend ${container} is up:"
    print_env
}

print_env() {
    if [[ ! -f "${env_file}" ]] || ! running; then
        echo "no local Convex backend is running; run: $0 start" >&2
        exit 1
    fi
    grep -v '^#' "${env_file}"
}

stop() {
    docker rm -f "${container}" >/dev/null 2>&1 || true
    rm -rf "${state}"
    echo "Convex backend ${container} removed"
}

case "${1:-}" in
start) start ;;
stop) stop ;;
env) print_env ;;
*) usage ;;
esac
