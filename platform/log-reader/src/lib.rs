//! The Log reader (ADR-0042): a host program that reads Controller Service
//! logs and redacts them for Core.
//!
//! It runs as `nemu-logs.service` and listens on a Unix socket, by default
//! `run/logs.sock` under the Controller directory (`NEMU_DIR`, default
//! `/opt/nemu`) next to the Updater's socket. `NEMU_LOG_READER_SOCKET`
//! overrides the path. Only `nemu-core` mounts it, and the socket belongs to
//! its container user (`NEMU_LOG_READER_CLIENT_UID`, default 10001) with mode
//! 0600. It reads the compose services through `docker compose logs` and the
//! host units through `journalctl`, and runs nothing else.
//!
//! # Wire format
//!
//! Each connection carries one request. Every message in either direction is
//! one JSON object on one line, ended by `\n`.
//!
//! The request names an operation, a service, and optionally `since`, in Unix
//! seconds:
//!
//! ```json
//! {"op":"snapshot","service":"zigbee","since":1764504000}
//! {"op":"tail","service":"core"}
//! ```
//!
//! `service` is one of `core`, `postgresql`, `mqttBroker`, `zigbee`,
//! `matter`, `updater`, `logReader` and `archiver`, the names of Core's
//! `Service`.
//!
//! The first reply is a snapshot: the most recent lines of the log, oldest
//! first, written at or after `since` when it is set. It holds at most
//! [`SNAPSHOT_MAX_LINES`] lines and [`SNAPSHOT_MAX_BYTES`] bytes of line text,
//! counted after redaction. `truncated` is true when either cap left out
//! older lines.
//!
//! ```json
//! {"ok":true,"lines":["...","..."],"truncated":false}
//! ```
//!
//! After a `snapshot` reply the Log reader closes the connection. After a
//! `tail` snapshot it sends each new line as it is written, until the client
//! closes the connection:
//!
//! ```json
//! {"line":"..."}
//! ```
//!
//! Appended lines start right after the snapshot's last line, so no line
//! appears twice or goes missing between them. If the service's log ends
//! (its container is removed, say), the Log reader closes the connection.
//!
//! A refused request gets one error reply, and then the connection closes:
//!
//! ```json
//! {"ok":false,"error":"unknownService","message":"..."}
//! ```
//!
//! | `error` | Meaning |
//! | --- | --- |
//! | `badRequest` | The line isn't a request this Log reader knows. |
//! | `unknownService` | The service has no Service log. |
//! | `sourceUnavailable` | Docker or journald couldn't read the log. |
//!
//! `message` is for people; clients branch on `error`. Every line, in a
//! snapshot or appended, has passed through a [`Redactor`].

mod daemon;
mod host;
mod redact;
mod service;
mod socket;

pub use daemon::{NEMU_CORE_UID, SOCKET_PATH, bind, serve};
pub use host::HostSource;
pub use redact::{REDACTED_LINE, Redactor};
pub use service::{Origin, Service};
pub use socket::{
    Followed, LogSource, Recent, SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_LINES, handle_connection,
};
