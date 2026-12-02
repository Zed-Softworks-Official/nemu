# Read Service logs through a host Log reader

Status: proposed. Amended by ADR-0044: live tailing requires a Local link.

Owners can read a Controller service's Service log on the dashboard and on mobile. A separate host program, the Log reader, reads those logs and redacts them: Docker's logs for the compose services and journald for the Updater and itself. It runs as `nemu-logs.service` and listens on a Unix socket under the Controller directory that only `nemu-core` mounts. That socket offers only reading Service logs. The Log reader redacts every line under the Support bundle rules before it crosses the socket, so Core never holds an unredacted line. The Log reader is a Rust crate in the `platform/` workspace (`log-reader`), and its socket client lives in the `core` binary next to the Updater client (ADR-0038). Each Release includes the Log reader binary, and the installer and the Updater install it the same way they install the Updater. Core enforces that only Owners can read Service logs.

Live tailing works only over a Local link (ADR-0044), and its lines arrive as sealed pushes on that link. Over Relay, a client gets a snapshot of the most recent lines. A Relay reply has to fit Convex's size limit, so a Relay snapshot can hold fewer lines than the same snapshot over a Local link; it's then marked truncated. This is a stated exception to ADR-0023: the client must know which path it's on, and a tail whose Local link closes stops. It doesn't switch to Relay.

## Considered options

- **Have the Updater serve Service logs.** Rejected. The Updater already runs `docker compose` as root, but it stays responsible only for installing Releases.
- **Mount the Docker socket into `nemu-core` or a log container.** Rejected. Mounting the Docker socket gives full Docker API access even read-only, which is root-equivalent, and would sit next to the network-facing services. It also can't read the Updater's journald log.
- **Redact in Core.** Rejected. A Core bug could then leak unredacted lines to a client.
- **Live tail over Relay.** Rejected. It would hold long-lived streams of encrypted envelopes open through the cloud for a troubleshooting view that a snapshot covers.

## Consequences

- Nemu stores no Service log. The stack files cap each container's Docker log (`json-file`, size and file count limits), and Service logs aren't part of a Home backup (ADR-0013).
- The Log reader is a Controller service: it appears in Controller health metrics, and the Release's health gate checks it.
- Reading a Service log writes no Audit record, because it changes nothing.
- The Support bundle (ADR-0026) reuses the Log reader and its redaction rules when it's built.
