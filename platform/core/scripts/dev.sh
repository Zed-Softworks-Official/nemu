#!/usr/bin/env bash
# Dev wrapper: ensure `nemu` exits when turbo/pnpm sends SIGINT/SIGTERM.
# cargo-watch runs children in a separate process group by default, so a plain
# bash trap on $$ does not reach the compiled binary.
set -euo pipefail

# shellcheck source=../../../scripts/stop-nemu-core.sh
source "$(dirname "$0")/../../../scripts/stop-nemu-core.sh"

trap stop_nemu_core EXIT INT TERM

# Keep `cargo run` / `nemu` in this shell's process group so signals propagate.
# cargo-watch watches only this crate by default; Core's library crates are
# its siblings in the workspace.
cargo watch --no-process-group \
    -w . -w ../api -w ../db -w ../home -w ../mqtt -w ../protocol -w ../relay \
    -w ../Cargo.toml -w ../Cargo.lock \
    -x run
