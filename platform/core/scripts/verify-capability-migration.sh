#!/usr/bin/env bash
set -euo pipefail

for command in initdb pg_ctl createdb diesel cargo; do
    if ! command -v "${command}" >/dev/null 2>&1; then
        echo "missing required command: ${command}" >&2
        exit 1
    fi
done

test_root="$(mktemp -d /tmp/nemu-capability.XXXXXX)"
data_dir="${test_root}/data"
socket_dir="${test_root}/socket"
database_name="nemu_capability_test"

cleanup() {
    if [[ -d "${data_dir}" ]]; then
        pg_ctl -D "${data_dir}" -m fast -w stop >/dev/null 2>&1 || true
    fi
    rm -rf "${test_root}"
}
trap cleanup EXIT

mkdir "${socket_dir}"
initdb -D "${data_dir}" --auth=trust --encoding=UTF8 --no-locale >/dev/null
pg_ctl -D "${data_dir}" -o "-F -h '' -k ${socket_dir}" -w start >/dev/null
createdb -h "${socket_dir}" "${database_name}"

database_url="postgresql://$(id -un)@/${database_name}?host=${socket_dir}"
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
cargo test --locked -p nemu-home -- --ignored devices::setup_store::tests::
cargo test --locked -p nemu-home access::tests -- --ignored
cargo test --locked -p nemu-home commissioning::tests -- --ignored
cargo test --locked -p nemu lan_tests::local_access_tests -- --ignored
cargo test --locked -p nemu-relay handler::tests -- --ignored
cargo test --locked -p nemu lan_tests::routing_tests -- --ignored
cargo test --locked -p nemu-home identity::tests -- --ignored
