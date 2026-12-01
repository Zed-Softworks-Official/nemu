#!/usr/bin/env bash
# Dev wrapper: ensure `nemu` exits when turbo/pnpm sends SIGINT/SIGTERM.
# cargo-watch runs children in a separate process group by default, so a plain
# bash trap on $$ does not reach the compiled binary.
set -euo pipefail

# shellcheck source=../../../scripts/stop-nemu-core.sh
source "$(dirname "$0")/../../../scripts/stop-nemu-core.sh"

trap stop_nemu_core EXIT INT TERM

# Core writes its journals to NEMU_DATA_DIR (default: the cwd). The cwd is a
# watched directory, so each write would restart Core. Keep them out of it.
repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
export NEMU_DATA_DIR="${NEMU_DATA_DIR:-$repo_root/.nemu-dev}"
mkdir -p "$NEMU_DATA_DIR"

# Keep `nemu` in this shell's process group so signals propagate.
# On a restart cargo-watch signals only its own child. Under `cargo run` that
# child is cargo, which leaves `nemu` holding the listen port. `exec` makes the
# child `nemu` itself.
# cargo-watch watches only this crate by default; Core's library crates are
# its siblings in the workspace.
cargo watch --no-process-group \
    -w . -w ../api -w ../db -w ../home -w ../mqtt -w ../protocol -w ../relay \
    -w ../Cargo.toml -w ../Cargo.lock \
    -x 'build --bin nemu' \
    -s 'exec "${CARGO_TARGET_DIR:-../target}/debug/nemu"'
