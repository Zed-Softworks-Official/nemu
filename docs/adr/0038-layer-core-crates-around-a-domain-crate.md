# Layer Core crates around a domain crate

Status: accepted; implemented in NEM-136.

Core moves from one crate to a Cargo workspace rooted at `platform/` (it also contains the Updater; the Matter adapter stays outside it until ADR-0036 replaces it). The split follows dependency direction, not folders. A domain crate, `home`, owns the Home's operations, the caller identity, and the domain errors. The transports (`api` for HTTP and WebSocket, `relay`, `mqtt`) depend on `home` and never on each other. `protocol` holds the wire types WebSocket and Relay share. `db` owns the schema and migrations. `core` is the binary: it reads configuration, owns the Local link listeners (ADR-0044; LAN TLS until then) and the Updater socket client, and wires everything together. This makes the compiler enforce the boundaries that ADR-0002 and ADR-0023 describe. It also means editing a transport doesn't rebuild the domain.

## Considered options

- **One crate per folder (`api`, `ws`, `relay`, `db`).** Rejected. The Relay calls HTTP handlers directly, and capabilities and pairing borrow HTTP auth and error types, so carving along folder lines would turn those cycles into crate cycles or one dependency hub.
- **A separate WebSocket crate.** Rejected. WebSocket is a route on the same axum server with the same auth. It is one of two transports for the one Client–Controller protocol, and `protocol` already gives it a shared contract with Relay.
- **Split Capabilities and History out of `home` now.** Deferred until workspace build times can be measured.

## Consequences

Library crates keep their internals crate-private, and each one exports on purpose what transports need. They report through `tracing` alone and know nothing about Error reporting (ADR-0037), which only the binary installs. `mqtt` implements a Command-publisher trait that `home` owns, which breaks the devices–MQTT cycle. A dependency-direction check keeps the layering from eroding.

## Implementation notes

- History cursors live in `home`'s `Home`, not in `api`: WebSocket and Relay share them, so a cursor opened on one transport continues on the other. Capability watches are Relay-only and live in `relay`'s state.
- `protocol` holds only items both transports read the same way: `required_nullable`, `DecisionBody`, and the error codes the Relay transport answers with itself (`relay_error`). Response bodies stay domain types in `home`, with their `Serialize` derives, so both transports send the same bytes.
- `api` and `relay` each map `DecisionBody` to `home`'s `Decision`, because `protocol` can't see `home` and `home` can't see `protocol`, so neither crate can hold the one mapping.
- `home::Error` carries an `ErrorKind`, not an HTTP status. `api` maps the kind to a status; `relay` sends the code, message and details as before.
- `home` doesn't re-export `db`. The Relay's replay windows and stored outcomes are queried in `home::relay_requests`, and `mqtt` names the Device row as `home::devices::Device`.
- `home` takes its host configuration as a plain `home::config::HomeConfig` the binary passes to `CapabilityService::new`, so each `Home` carries its own History journal path and PostgreSQL data directory. Its `CapabilityService` owns that Home's History admission health too (the journal the flush loop opened, disk-floor stops, queue pressure). There is no process-wide install to forget, and no default journal path to fall back to.
- `system` (`nemu-system`) reads the host the Controller runs on from `/proc` and `/sys` under a configurable root. It is a leaf crate that only `home` may depend on, and it knows nothing about the database, Memberships, MQTT, or the cloud.
- The Updater keeps its package name `updater`, because the name is its binary name. The Docker build context stays the repo root.
- `local-link` (`nemu-local-link`) is the browser Local link endpoint (ADR-0044), built on webrtc-rs's sans-IO core (`rtc`) with the ring provider, so every link of an endpoint shares one UDP port per address (Core's 6368, the Updater's 6369). It is a leaf crate that only `core` and the Updater may depend on, so the Updater can run it on its own small runtime without pulling in `home` or `relay`. It answers an offer with host candidates only, splits messages into frames of at most 64 KB, reports whether a link's selected route is a LAN host route, limits links per Access Client, and closes links that don't connect in time or go idle. It never sees the Controller identity key or envelopes: the caller signs the answer and handles the messages.
