#!/usr/bin/env bash
set -euo pipefail

database_name="nemu_capability_test"
test_root=""
container=""

require() {
    for command in "$@"; do
        if ! command -v "${command}" >/dev/null 2>&1; then
            echo "missing required command: ${command}" >&2
            exit 1
        fi
    done
}

cleanup() {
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

require diesel cargo
if command -v initdb >/dev/null 2>&1; then
    start_local_postgres
else
    start_container_postgres
fi
export DATABASE_URL="${database_url}"
export CAPABILITY_TEST_DATABASE_URL="${database_url}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
db_dir="$(cd "${script_dir}/../../db" && pwd)"
cd "${db_dir}"

diesel migration run
diesel migration revert
diesel migration run
cargo test --locked -p nemu-home \
    capabilities::persistence::tests::tombstones_resurrect_only_an_exact_identity_match \
    -- --ignored --exact
cargo test --locked -p nemu-home \
    capabilities::history::tests::stores_one_row_per_observation_and_keeps_recording_since \
    -- --ignored --exact
cargo test --locked -p nemu-home -- --ignored command_audit_diagnostic_
# Those tests leave Diagnostic partitions behind; regenerating must ignore them.
diesel print-schema | diff -u src/schema.rs -
cargo test --locked -p nemu-home -- --ignored commands::outcome_tests::
cargo test --locked -p nemu-home -- --ignored devices::state_report::tests::
cargo test --locked -p nemu-home -- --ignored devices::setup_store::tests::
cargo test --locked -p nemu-home -- --ignored devices::registry::tests::
cargo test --locked -p nemu-home access::tests -- --ignored
cargo test --locked -p nemu-home commissioning::tests -- --ignored
cargo test --locked -p nemu lan_tests::access_client_tests -- --ignored
cargo test --locked -p nemu lan_tests::channel_handoff_tests -- --ignored
cargo test --locked -p nemu lan_tests::retired_http_tests -- --ignored
cargo test --locked -p nemu-relay handler::tests -- --ignored
cargo test --locked -p nemu lan_tests::routing_tests -- --ignored
cargo test --locked -p nemu lan_tests::canary_registration_tests -- --ignored
cargo test --locked -p nemu lan_tests::health_trend_tests -- --ignored
cargo test --locked -p nemu lan_tests::system_status_tests -- --ignored
cargo test --locked -p nemu lan_tests::updates_tests -- --ignored
cargo test --locked -p nemu lan_tests::service_log_tests -- --ignored
cargo test --locked -p nemu-home identity::tests -- --ignored
cargo test --locked -p nemu-home home_timezone::tests -- --ignored
cargo test --locked -p nemu lan_tests::home_timezone_location_tests -- --ignored
cargo test --locked -p nemu lan_tests::backup_key_tests -- --ignored
cargo test --locked -p nemu lan_tests::automation_tests -- --ignored
cargo test --locked -p nemu lan_tests::automation_run_tests -- --ignored
cargo test --locked -p nemu lan_tests::state_trigger_tests -- --ignored
cargo test --locked -p nemu lan_tests::time_trigger_tests -- --ignored
cargo test --locked -p nemu lan_tests::automation_attention_tests -- --ignored
cargo test --locked -p nemu lan_tests::backup_tests -- --ignored
cargo test --locked -p nemu lan_tests::home_backup_tests -- --ignored
cargo test --locked -p nemu lan_tests::cloud_backup_tests -- --ignored
# The Archiver dumps and loads the Home with the local pg_dump and psql, which
# need the server's major version.
tools_major="$(pg_dump --version 2>/dev/null | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
server_major="$(psql "${database_url}" -Atc 'SHOW server_version_num' | cut -c1-2)"
if [ "${tools_major}" = "${server_major}" ]; then
    cargo test --locked -p archiver -- --ignored
else
    echo "Skipping the Archiver database tests: pg_dump ${tools_major:-missing}, server ${server_major}" >&2
fi
