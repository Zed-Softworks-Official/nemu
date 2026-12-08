#!/usr/bin/env bash
set -euo pipefail

database_name="nemu_capability_test"
test_root=""
container=""
valkey_container=""

require() {
    for command in "$@"; do
        if ! command -v "${command}" >/dev/null 2>&1; then
            echo "missing required command: ${command}" >&2
            exit 1
        fi
    done
}

cleanup() {
    if [[ -n "${valkey_container}" ]]; then
        docker rm -f "${valkey_container}" >/dev/null 2>&1 || true
    fi
    if [[ -n "${container}" ]]; then
        docker rm -f "${container}" >/dev/null 2>&1 || true
    fi
    if [[ -n "${test_root}" ]]; then
        if [[ -d "${test_root}/data" ]]; then
            pg_ctl -D "${test_root}/data" -m fast -w stop >/dev/null 2>&1 || true
        fi
        rm -rf "${test_root}"
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_local_postgres() {
    require pg_ctl createdb
    test_root="$(mktemp -d /tmp/nemu-capability.XXXXXX)"
    local socket_dir="${test_root}/socket"
    mkdir "${socket_dir}"
    initdb -D "${test_root}/data" --auth=trust --encoding=UTF8 --no-locale >/dev/null
    pg_ctl -D "${test_root}/data" -o "-F -h '' -k ${socket_dir}" -w start >/dev/null
    createdb -h "${socket_dir}" "${database_name}"
    database_url="postgresql://$(id -un)@/${database_name}?host=${socket_dir}"
}

start_container_postgres() {
    require docker
    container="nemu-capability-$$-${RANDOM}"
    docker run -d --name "${container}" --label nemu.verify-capability-migration \
        -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB="${database_name}" \
        -p 127.0.0.1::5432 postgres:18-alpine >/dev/null
    local attempt
    for ((attempt = 0; attempt < 60; attempt++)); do
        if docker exec "${container}" pg_isready -q -h 127.0.0.1 -U postgres; then
            local address
            address="$(docker port "${container}" 5432/tcp | head -n 1)"
            database_url="postgresql://postgres@127.0.0.1:${address##*:}/${database_name}"
            return
        fi
        sleep 1
    done
    echo "PostgreSQL container ${container} did not accept connections" >&2
    docker logs "${container}" >&2 || true
    exit 1
}

start_container_valkey() {
    require docker
    local password
    password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    valkey_container="nemu-valkey-$$-${RANDOM}"
    docker run -d --name "${valkey_container}" --label nemu.verify-capability-migration \
        -p 127.0.0.1::6379 valkey/valkey:9-alpine \
        valkey-server --requirepass "${password}" --save "" --appendonly no >/dev/null
    local attempt
    for ((attempt = 0; attempt < 30; attempt++)); do
        if docker exec "${valkey_container}" valkey-cli -a "${password}" --no-auth-warning ping 2>/dev/null | grep -q PONG; then
            local address
            address="$(docker port "${valkey_container}" 6379/tcp | head -n 1)"
            valkey_url="redis://:${password}@127.0.0.1:${address##*:}"
            return
        fi
        sleep 1
    done
    echo "Valkey container ${valkey_container} did not accept connections" >&2
    docker logs "${valkey_container}" >&2 || true
    exit 1
}

require diesel cargo
if command -v initdb >/dev/null 2>&1; then
    start_local_postgres
else
    start_container_postgres
fi
export DATABASE_URL="${database_url}"
export CAPABILITY_TEST_DATABASE_URL="${database_url}"
start_container_valkey
export CACHE_TEST_VALKEY_URL="${valkey_url}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
db_dir="$(cd "${script_dir}/../../db" && pwd)"
cd "${db_dir}"

diesel migration run
diesel migration revert
diesel migration run
# Every ignored test in these crates needs this database, so each crate runs
# whole: a new database test module can't be left out (NEM-494).
cargo test --locked -p nemu-home -- --ignored
# The Diagnostic tests leave partitions behind; regenerating must ignore them.
diesel print-schema | diff -u src/schema.rs -
cargo test --locked -p nemu-relay -- --ignored
cargo test --locked -p nemu-mqtt -- --ignored
cargo test --locked -p nemu -- --ignored
# The Archiver dumps and loads the Home with the local pg_dump and psql, which
# need the server's major version.
tools_major="$(pg_dump --version 2>/dev/null | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
server_major="$(psql "${database_url}" -Atc 'SHOW server_version_num' | cut -c1-2)"
if [ "${tools_major}" = "${server_major}" ]; then
    cargo test --locked -p archiver -- --ignored
else
    echo "Skipping the Archiver database tests: pg_dump ${tools_major:-missing}, server ${server_major}" >&2
fi
