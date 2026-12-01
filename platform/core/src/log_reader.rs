//! The concrete Log reader client: [`ServiceLogReader`] over the host Log
//! reader's Unix socket (ADR-0042). The wire format is documented in the
//! `log-reader` crate.

use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, Utc};
use nemu_home::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
    ServiceLogTail,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::mpsc;

/// Default path of the Log reader socket inside the `nemu-core` container,
/// in the host's `/opt/nemu/run` that Compose mounts for the Updater too.
pub const DEFAULT_LOG_READER_SOCKET: &str = "/run/nemu-updater/logs.sock";
/// The Log reader gives Docker or journald 10 s; clients wait 20 s for Core.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(15);
/// The Controller health check waits only briefly.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(2);
/// Appended lines Core holds for a slow client before it stops reading the
/// Log reader.
const TAIL_BUFFER: usize = 256;

/// The host Log reader, reached over its Unix socket. Core checks the Owner
/// role before it asks; the Log reader trusts the socket's owner.
pub struct SocketLogReader {
    socket: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Op {
    Snapshot,
    Tail,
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

/// A line the Log reader appended to a tail.
#[derive(Deserialize)]
struct Appended {
    line: String,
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
    /// The connection stays open while the returned stream lives: the Log
    /// reader takes a closed connection as the end of a tail.
    async fn open(
        &self,
        request: Option<&Request>,
    ) -> Result<(String, BufReader<UnixStream>), LogReaderFailure> {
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
        let mut stream = BufReader::new(stream);
        let mut reply = String::new();
        stream
            .read_line(&mut reply)
            .await
            .map_err(|_| LogReaderFailure::Unavailable)?;
        Ok((reply, stream))
    }

    /// Opens `request` and reads its snapshot reply, within [`SNAPSHOT_TIMEOUT`].
    async fn open_snapshot(
        &self,
        request: Request,
    ) -> Result<(ServiceLogSnapshot, BufReader<UnixStream>), LogReaderFailure> {
        let (reply, stream) = tokio::time::timeout(SNAPSHOT_TIMEOUT, self.open(Some(&request)))
            .await
            .map_err(|_| LogReaderFailure::Unavailable)??;
        match serde_json::from_str(&reply).map_err(|_| LogReaderFailure::Unavailable)? {
            Reply::Snapshot { lines, truncated } => {
                Ok((ServiceLogSnapshot { lines, truncated }, stream))
            }
            Reply::Refused {
                error: ErrorCode::UnknownService,
                ..
            } => Err(LogReaderFailure::NoLog),
            Reply::Refused {
                error: ErrorCode::SourceUnavailable | ErrorCode::Other,
                message,
            } => Err(LogReaderFailure::Unreadable(message)),
        }
    }
}

fn request(op: Op, service: LoggedService, since: Option<DateTime<Utc>>) -> Request {
    Request {
        op,
        service,
        since: since.map(|since| u64::try_from(since.timestamp()).unwrap_or(0)),
    }
}

/// Forwards each appended line until the log ends or `lines` is dropped,
/// then closes the connection.
async fn forward_appended(mut stream: BufReader<UnixStream>, lines: mpsc::Sender<String>) {
    let mut reply = String::new();
    loop {
        reply.clear();
        tokio::select! {
            () = lines.closed() => return,
            read = stream.read_line(&mut reply) => {
                if !matches!(read, Ok(1..)) {
                    return;
                }
            }
        }
        let Ok(Appended { line }) = serde_json::from_str(&reply) else {
            return;
        };
        if lines.send(line).await.is_err() {
            return;
        }
    }
}

impl ServiceLogReader for SocketLogReader {
    fn snapshot(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogSnapshot> {
        let request = request(Op::Snapshot, service, since);
        Box::pin(async move { Ok(self.open_snapshot(request).await?.0) })
    }

    fn tail(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogTail> {
        let request = request(Op::Tail, service, since);
        Box::pin(async move {
            let (snapshot, stream) = self.open_snapshot(request).await?;
            let (sender, lines) = mpsc::channel(TAIL_BUFFER);
            tokio::spawn(forward_appended(stream, sender));
            Ok(ServiceLogTail { snapshot, lines })
        })
    }

    /// Any reply counts: an empty request earns a `badRequest`.
    fn answers(&self) -> std::pin::Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async {
            matches!(
                tokio::time::timeout(ANSWER_TIMEOUT, self.open(None)).await,
                Ok(Ok((reply, _))) if !reply.is_empty()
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

    /// A listening socket in a directory of its own.
    fn fake_socket() -> (PathBuf, PathBuf, UnixListener) {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "nemu-core-logs-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("logs.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        (dir, socket, listener)
    }

    /// A Log reader socket that answers each connection with the next of
    /// `replies`, and returns the requests it read.
    fn fake_log_reader(
        replies: Vec<&'static str>,
    ) -> (PathBuf, tokio::task::JoinHandle<Vec<String>>) {
        let (dir, socket, listener) = fake_socket();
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

    /// A Log reader socket that answers one tail request with `replies`,
    /// then waits for the client to close the connection unless `end_log`,
    /// and returns the request it read.
    fn fake_tailing_log_reader(
        replies: Vec<&'static str>,
        end_log: bool,
    ) -> (PathBuf, tokio::task::JoinHandle<String>) {
        let (dir, socket, listener) = fake_socket();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut read = BufReader::new(read);
            let mut request = String::new();
            read.read_line(&mut request).await.unwrap();
            for reply in replies {
                write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            if !end_log {
                let mut rest = String::new();
                assert_eq!(read.read_line(&mut rest).await.unwrap(), 0);
            }
            let _ = std::fs::remove_dir_all(&dir);
            request.trim().to_string()
        });
        (socket, server)
    }

    #[tokio::test]
    async fn a_tail_reads_the_snapshot_then_each_appended_line_until_it_is_dropped() {
        let (socket, server) = fake_tailing_log_reader(
            vec![
                r#"{"ok":true,"lines":["one","two"],"truncated":false}"#,
                r#"{"line":"three"}"#,
                r#"{"line":"four"}"#,
            ],
            false,
        );
        let reader = SocketLogReader::new(&socket);

        let since = "2025-11-30T12:00:00Z".parse().unwrap();
        let mut tail = reader
            .tail(LoggedService::Zigbee, Some(since))
            .await
            .unwrap();

        assert_eq!(
            tail.snapshot,
            ServiceLogSnapshot {
                lines: vec!["one".into(), "two".into()],
                truncated: false,
            }
        );
        assert_eq!(tail.lines.recv().await.as_deref(), Some("three"));
        assert_eq!(tail.lines.recv().await.as_deref(), Some("four"));
        drop(tail);
        assert_eq!(
            server.await.unwrap(),
            r#"{"op":"tail","service":"zigbee","since":1764504000}"#
        );
    }

    #[tokio::test]
    async fn a_tail_ends_when_its_log_ends() {
        let (socket, server) = fake_tailing_log_reader(
            vec![
                r#"{"ok":true,"lines":[],"truncated":false}"#,
                r#"{"line":"last"}"#,
            ],
            true,
        );
        let reader = SocketLogReader::new(&socket);

        let mut tail = reader.tail(LoggedService::Matter, None).await.unwrap();

        assert_eq!(tail.lines.recv().await.as_deref(), Some("last"));
        assert_eq!(tail.lines.recv().await, None);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_refused_tail_is_the_same_failure_as_a_refused_snapshot() {
        let (socket, _server) = fake_tailing_log_reader(
            vec![r#"{"ok":false,"error":"unknownService","message":"no Service log"}"#],
            true,
        );
        let reader = SocketLogReader::new(&socket);

        assert_eq!(
            reader.tail(LoggedService::Core, None).await.err(),
            Some(LogReaderFailure::NoLog)
        );
        assert_eq!(
            SocketLogReader::new("/nonexistent/nemu-logs.sock")
                .tail(LoggedService::Core, None)
                .await
                .err(),
            Some(LogReaderFailure::Unavailable)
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
