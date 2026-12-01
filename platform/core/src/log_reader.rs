//! The concrete Log reader client: [`ServiceLogReader`] over the host Log
//! reader's Unix socket (ADR-0042). The wire format is documented in the
//! `log-reader` crate.

use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, Utc};
use nemu_home::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

/// Default path of the Log reader socket inside the `nemu-core` container,
/// in the host's `/opt/nemu/run` that Compose mounts for the Updater too.
pub const DEFAULT_LOG_READER_SOCKET: &str = "/run/nemu-updater/logs.sock";
/// Docker and journald can take a while on a busy host.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(30);
/// The Controller health check waits only briefly.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(2);

/// The host Log reader, reached over its Unix socket. Core checks the Owner
/// role before it asks; the Log reader trusts the socket's owner.
pub struct SocketLogReader {
    socket: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Op {
    Snapshot,
}

#[derive(Serialize)]
struct Request {
    op: Op,
    service: LoggedService,
    /// Unix seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    since: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ErrorCode {
    UnknownService,
    SourceUnavailable,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Reply {
    Snapshot {
        lines: Vec<String>,
        truncated: bool,
    },
    Refused {
        error: ErrorCode,
        #[serde(default)]
        message: String,
    },
}

impl SocketLogReader {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
        }
    }

    /// Sends `request` (nothing for `None`) and reads the first reply line.
    async fn exchange(&self, request: Option<&Request>) -> Result<String, LogReaderFailure> {
        let mut stream = UnixStream::connect(&self.socket)
            .await
            .map_err(|_| LogReaderFailure::Unavailable)?;
        let mut line = match request {
            Some(request) => {
                serde_json::to_vec(request).map_err(|_| LogReaderFailure::Unavailable)?
            }
            None => Vec::new(),
        };
        line.push(b'\n');
        stream
            .write_all(&line)
            .await
            .map_err(|_| LogReaderFailure::Unavailable)?;
        let mut reply = String::new();
        BufReader::new(stream)
            .read_line(&mut reply)
            .await
            .map_err(|_| LogReaderFailure::Unavailable)?;
        Ok(reply)
    }
}

impl ServiceLogReader for SocketLogReader {
    fn snapshot(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogSnapshot> {
        let request = Request {
            op: Op::Snapshot,
            service,
            since: since.map(|since| u64::try_from(since.timestamp()).unwrap_or(0)),
        };
        Box::pin(async move {
            let reply = tokio::time::timeout(SNAPSHOT_TIMEOUT, self.exchange(Some(&request)))
                .await
                .map_err(|_| LogReaderFailure::Unavailable)??;
            match serde_json::from_str(&reply).map_err(|_| LogReaderFailure::Unavailable)? {
                Reply::Snapshot { lines, truncated } => Ok(ServiceLogSnapshot { lines, truncated }),
                Reply::Refused {
                    error: ErrorCode::UnknownService,
                    ..
                } => Err(LogReaderFailure::NoLog),
                Reply::Refused {
                    error: ErrorCode::SourceUnavailable | ErrorCode::Other,
                    message,
                } => Err(LogReaderFailure::Unreadable(message)),
            }
        })
    }

    /// Any reply counts: an empty request earns a `badRequest`.
    fn answers(&self) -> std::pin::Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async {
            matches!(
                tokio::time::timeout(ANSWER_TIMEOUT, self.exchange(None)).await,
                Ok(Ok(reply)) if !reply.is_empty()
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use nemu_home::service_log::{
        LogReaderFailure, LoggedService, ServiceLogReader, ServiceLogSnapshot,
    };
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    use super::SocketLogReader;

    /// A Log reader socket that answers each connection with the next of
    /// `replies`, and returns the requests it read.
    fn fake_log_reader(
        replies: Vec<&'static str>,
    ) -> (PathBuf, tokio::task::JoinHandle<Vec<String>>) {
        let dir = std::env::temp_dir().join(format!(
            "nemu-core-logs-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("logs.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for reply in replies {
                let (stream, _) = listener.accept().await.unwrap();
                let (read, mut write) = stream.into_split();
                let mut line = String::new();
                BufReader::new(read).read_line(&mut line).await.unwrap();
                seen.push(line.trim().to_string());
                write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            let _ = std::fs::remove_dir_all(&dir);
            seen
        });
        (socket, server)
    }

    #[tokio::test]
    async fn a_snapshot_is_asked_for_and_read_back() {
        let (socket, server) = fake_log_reader(vec![
            r#"{"ok":true,"lines":["one","two"],"truncated":true}"#,
            r#"{"ok":true,"lines":[],"truncated":false}"#,
            r#"{"ok":false,"error":"sourceUnavailable","message":"docker is down"}"#,
            r#"{"ok":false,"error":"unknownService","message":"no Service log"}"#,
        ]);
        let reader = SocketLogReader::new(&socket);

        let since = "2025-11-30T12:00:00Z".parse().unwrap();
        assert_eq!(
            reader.snapshot(LoggedService::Zigbee, Some(since)).await,
            Ok(ServiceLogSnapshot {
                lines: vec!["one".into(), "two".into()],
                truncated: true,
            })
        );
        assert_eq!(
            reader.snapshot(LoggedService::MqttBroker, None).await,
            Ok(ServiceLogSnapshot {
                lines: vec![],
                truncated: false,
            })
        );
        assert_eq!(
            reader.snapshot(LoggedService::Core, None).await,
            Err(LogReaderFailure::Unreadable("docker is down".into()))
        );
        assert_eq!(
            reader.snapshot(LoggedService::LogReader, None).await,
            Err(LogReaderFailure::NoLog)
        );

        assert_eq!(
            server.await.unwrap(),
            [
                r#"{"op":"snapshot","service":"zigbee","since":1764504000}"#,
                r#"{"op":"snapshot","service":"mqttBroker"}"#,
                r#"{"op":"snapshot","service":"core"}"#,
                r#"{"op":"snapshot","service":"logReader"}"#,
            ]
        );
    }

    #[tokio::test]
    async fn a_socket_that_answers_is_up() {
        let (socket, server) = fake_log_reader(vec![
            r#"{"ok":false,"error":"badRequest","message":"unknown"}"#,
        ]);
        let reader = SocketLogReader::new(&socket);

        assert!(reader.answers().await);
        assert_eq!(server.await.unwrap(), [""]);
    }

    #[tokio::test]
    async fn a_missing_log_reader_is_unavailable_and_down() {
        let reader = SocketLogReader::new("/nonexistent/nemu-logs.sock");

        assert_eq!(
            reader.snapshot(LoggedService::Core, None).await,
            Err(LogReaderFailure::Unavailable)
        );
        assert!(!reader.answers().await);
    }
}
