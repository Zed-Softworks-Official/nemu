# syntax=docker/dockerfile:1

FROM rust:1.100.1-bookworm AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*

# The build context is the repo root. Core is the `nemu` package of the
# workspace in platform/ (ADR-0038). Cargo loads every workspace member, so
# the Updater's manifest and sources come along even though only `nemu` is
# built. rust-toolchain.toml stays out: it would make rustup download clippy
# and rustfmt on every build. The base image tag pins the toolchain instead.
WORKDIR /src

COPY platform/Cargo.toml platform/Cargo.lock platform/
COPY platform/core/Cargo.toml platform/core/
COPY platform/core/src platform/core/src
COPY platform/api/Cargo.toml platform/api/
COPY platform/api/src platform/api/src
COPY platform/db/Cargo.toml platform/db/diesel.toml platform/db/
COPY platform/db/migrations platform/db/migrations
COPY platform/db/src platform/db/src
COPY platform/home/Cargo.toml platform/home/
COPY platform/home/src platform/home/src
COPY platform/mqtt/Cargo.toml platform/mqtt/
COPY platform/mqtt/src platform/mqtt/src
COPY platform/protocol/Cargo.toml platform/protocol/
COPY platform/protocol/src platform/protocol/src
COPY platform/relay/Cargo.toml platform/relay/
COPY platform/relay/src platform/relay/src
COPY platform/system/Cargo.toml platform/system/
COPY platform/system/src platform/system/src
COPY platform/updater/Cargo.toml platform/updater/
COPY platform/updater/src platform/updater/src
COPY platform/log-reader/Cargo.toml platform/log-reader/
COPY platform/log-reader/src platform/log-reader/src
COPY platform/local-link/Cargo.toml platform/local-link/
COPY platform/local-link/src platform/local-link/src
COPY platform/archiver/Cargo.toml platform/archiver/
COPY platform/archiver/src platform/archiver/src
COPY platform/restarter/Cargo.toml platform/restarter/
COPY platform/restarter/src platform/restarter/src
COPY platform/backup-format/Cargo.toml platform/backup-format/
COPY platform/backup-format/src platform/backup-format/src

WORKDIR /src/platform

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/platform/target \
    cargo build --release -p nemu \
    && cp /src/platform/target/release/nemu /usr/local/bin/nemu-core

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libpq5 curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --uid 10001 nemu \
    && install -d -o nemu -g nemu /var/lib/nemu

COPY --from=builder /usr/local/bin/nemu-core /usr/local/bin/nemu-core

USER nemu
EXPOSE 6368

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:6368/api/health >/dev/null || exit 1

ENV NEMU_LISTEN_ADDR=0.0.0.0:6368

CMD ["nemu-core"]
