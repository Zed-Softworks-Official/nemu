use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::{Service, redact};

pub const SNAPSHOT_MAX_LINES: usize = 500;
pub const SNAPSHOT_MAX_BYTES: usize = 256 * 1024;
const LINES_TO_SPOT_TRUNCATION: usize = SNAPSHOT_MAX_LINES + 1;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// New lines from a service, until `stop` is called or the service's log ends.
pub struct Followed {
    pub lines: Box<dyn Iterator<Item = String> + Send>,
    pub stop: Box<dyn FnOnce() + Send>,
}

/// A service's most recent lines, and where they end.
pub struct Recent<C> {
    pub lines: Vec<String>,
    pub end: C,
}

pub trait LogSource: Send + Sync {
    /// A place between two lines of a service's log.
    type Cursor: Send;

    /// The most recent `limit` lines, oldest first, written at or after
    /// `since` (Unix seconds) when it is set.
    fn recent(
        &self,
        service: Service,
        since: Option<u64>,
        limit: usize,
    ) -> Result<Recent<Self::Cursor>, String>;
    /// Every line written after `after`, then each new line as it is written.
    fn follow(&self, service: Service, after: Self::Cursor) -> Result<Followed, String>;
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Op {
    Snapshot,
    Tail,
}

#[derive(Debug, Deserialize)]
struct RawRequest {
    op: Op,
    service: String,
    #[serde(default)]
    since: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum ErrorCode {
    BadRequest,
    UnknownService,
    SourceUnavailable,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum Reply {
    Snapshot {
        ok: bool,
        lines: Vec<String>,
        truncated: bool,
    },
    Error {
        ok: bool,
        error: ErrorCode,
        message: String,
    },
}

impl Reply {
    fn error(error: ErrorCode, message: impl Into<String>) -> Self {
        Self::Error {
            ok: false,
            error,
            message: message.into(),
        }
    }
}

struct Request {
    op: Op,
    service: Service,
    since: Option<u64>,
}

fn parse(line: &str) -> Result<Request, Reply> {
    let raw: RawRequest = serde_json::from_str(line.trim())
        .map_err(|_| Reply::error(ErrorCode::BadRequest, "unknown request"))?;
    let service =
        serde_json::from_value(serde_json::Value::String(raw.service.clone())).map_err(|_| {
            Reply::error(
                ErrorCode::UnknownService,
                format!("no Service log for {:?}", raw.service),
            )
        })?;
    Ok(Request {
        op: raw.op,
        service,
        since: raw.since,
    })
}

pub fn handle_connection<S: LogSource>(stream: UnixStream, source: &S) {
    let _ = stream.set_read_timeout(Some(REQUEST_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQUEST_TIMEOUT));
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let request = match parse(&line) {
        Ok(request) => request,
        Err(reply) => {
            let _ = send(&stream, &reply);
            return;
        }
    };
    match request.op {
        Op::Snapshot => {
            let reply = read_snapshot(source, &request)
                .map_or_else(|refused| refused, |(snapshot, _)| snapshot);
            let _ = send(&stream, &reply);
        }
        Op::Tail => tail(&stream, source, &request),
    }
}

fn read_snapshot<S: LogSource>(source: &S, request: &Request) -> Result<(Reply, S::Cursor), Reply> {
    let recent = source
        .recent(request.service, request.since, LINES_TO_SPOT_TRUNCATION)
        .map_err(|message| Reply::error(ErrorCode::SourceUnavailable, message))?;
    let lines = recent
        .lines
        .iter()
        .map(|line| redact(request.service, line))
        .collect();
    Ok((snapshot(lines), recent.end))
}

#[derive(Serialize)]
struct Appended {
    line: String,
}

/// Follows from where the snapshot ends, so no line is sent twice or lost.
fn snapshot_then_follow<S: LogSource>(
    source: &S,
    request: &Request,
) -> Result<(Reply, Followed), Reply> {
    let (snapshot, end) = read_snapshot(source, request)?;
    let followed = source
        .follow(request.service, end)
        .map_err(|message| Reply::error(ErrorCode::SourceUnavailable, message))?;
    Ok((snapshot, followed))
}

fn tail<S: LogSource>(stream: &UnixStream, source: &S, request: &Request) {
    let (snapshot, followed) = match snapshot_then_follow(source, request) {
        Ok(started) => started,
        Err(refused) => {
            let _ = send(stream, &refused);
            return;
        }
    };
    if send(stream, &snapshot).is_err() {
        (followed.stop)();
        return;
    }
    let Ok(watched) = stream.try_clone() else {
        (followed.stop)();
        return;
    };
    let stop = followed.stop;
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let _ = watched.set_read_timeout(None);
            let _ = std::io::copy(&mut &watched, &mut std::io::sink());
            stop();
        });
        for line in followed.lines {
            let line = redact(request.service, &line);
            if send(stream, &Appended { line }).is_err() {
                break;
            }
        }
        let _ = stream.shutdown(Shutdown::Both);
    });
}

fn snapshot(raw: Vec<String>) -> Reply {
    let mut bytes = 0;
    let kept = raw
        .iter()
        .rev()
        .take(SNAPSHOT_MAX_LINES)
        .take_while(|line| {
            bytes += line.len();
            bytes <= SNAPSHOT_MAX_BYTES
        })
        .count();
    let truncated = kept < raw.len();
    let mut lines = raw;
    lines.drain(..lines.len() - kept);
    Reply::Snapshot {
        ok: true,
        lines,
        truncated,
    }
}

fn send(mut stream: &UnixStream, reply: &impl Serialize) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(reply).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    stream.write_all(&bytes)
}
