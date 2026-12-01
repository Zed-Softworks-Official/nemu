//! Service log tails on the LAN WebSocket (ADR-0042). Relay refuses them, so
//! a tail ends when its WebSocket closes and never moves to Relay.

use std::collections::{HashMap, VecDeque};
use std::future::poll_fn;
use std::task::Poll;
use std::time::Duration;

use nemu_home::Home;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::service_log::{LiveTail, ServiceLogRequest, start_service_log_tail};
use serde_json::{Value, json};
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::Instant;

/// Tails end after the client sends nothing on their WebSocket for this long.
pub(crate) const TAIL_IDLE: Duration = Duration::from_secs(30 * 60);

/// The Service log tails one WebSocket runs, by `requestId`. Dropping it
/// ends them all. A tail starts off the socket's loop, since reading its
/// snapshot can take seconds.
pub(crate) struct SocketTails {
    starting: JoinSet<(String, nemu_home::Result<LiveTail>)>,
    starts: HashMap<String, AbortHandle>,
    running: HashMap<String, LiveTail>,
    outgoing: VecDeque<Value>,
    last_activity: Instant,
}

impl SocketTails {
    pub(crate) fn new() -> Self {
        Self {
            starting: JoinSet::new(),
            starts: HashMap::new(),
            running: HashMap::new(),
            outgoing: VecDeque::new(),
            last_activity: Instant::now(),
        }
    }

    /// The client sent something, so its tails aren't idle.
    pub(crate) fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    /// Starts a tail. Its snapshot, or its refusal, comes from [`Self::next`];
    /// a refusal that needs no Log reader comes back at once.
    pub(crate) fn start(
        &mut self,
        home: &Home,
        auth: &AuthenticatedClient,
        request_id: String,
        request: ServiceLogRequest,
    ) -> Option<Value> {
        if self.running.contains_key(&request_id) || self.starts.contains_key(&request_id) {
            return Some(refusal(
                &request_id,
                "tail_already_running",
                "A tail with this requestId is already running on this socket.",
            ));
        }
        let (home, auth, id) = (home.clone(), auth.clone(), request_id.clone());
        let start = self.starting.spawn(async move {
            let started = start_service_log_tail(&home, &auth, request).await;
            (id, started)
        });
        self.starts.insert(request_id, start);
        None
    }

    /// Ends the client's tail, or stops it starting. `None` when no such
    /// tail runs.
    pub(crate) fn end(&mut self, request_id: &str) -> Option<Value> {
        if let Some(start) = self.starts.remove(request_id) {
            start.abort();
            return Some(ended(request_id, "closed"));
        }
        self.running
            .remove(request_id)
            .map(|_| ended(request_id, "closed"))
    }

    /// The next message for the client: an appended line, or a tail that
    /// ended on its own. Pending while no tail runs.
    pub(crate) async fn next(&mut self) -> Value {
        loop {
            if let Some(message) = self.outgoing.pop_front() {
                return message;
            }
            if self.running.is_empty() && self.starting.is_empty() {
                return std::future::pending().await;
            }
            let idle_at = self.last_activity + TAIL_IDLE;
            tokio::select! {
                Some(done) = self.starting.join_next(), if !self.starting.is_empty() => {
                    let Ok((request_id, started)) = done else {
                        continue;
                    };
                    self.starts.remove(&request_id);
                    return match started {
                        Ok(tail) => {
                            let reply = json!({
                                "type": "serviceLogTailStarted",
                                "requestId": request_id,
                                "lines": tail.snapshot.lines,
                                "truncated": tail.snapshot.truncated,
                            });
                            self.running.insert(request_id, tail);
                            reply
                        }
                        Err(error) => refusal(&request_id, &error.code, &error.message),
                    };
                }
                () = tokio::time::sleep_until(idle_at), if !self.running.is_empty() => {
                    if self.last_activity + TAIL_IDLE <= Instant::now() {
                        for (request_id, _) in self.running.drain() {
                            self.outgoing.push_back(ended(&request_id, "idle"));
                        }
                    }
                }
                (request_id, line) = poll_fn(|cx| {
                    self.running
                        .iter_mut()
                        .find_map(|(request_id, tail)| match tail.lines.poll_recv(cx) {
                            Poll::Ready(line) => Some(Poll::Ready((request_id.clone(), line))),
                            Poll::Pending => None,
                        })
                        .unwrap_or(Poll::Pending)
                }), if !self.running.is_empty() => {
                    return match line {
                        Some(line) => json!({
                            "type": "serviceLogLine",
                            "requestId": request_id,
                            "line": line,
                        }),
                        None => {
                            self.running.remove(&request_id);
                            ended(&request_id, "closed")
                        }
                    };
                }
            }
        }
    }
}

fn ended(request_id: &str, reason: &str) -> Value {
    json!({ "type": "serviceLogTailEnded", "requestId": request_id, "reason": reason })
}

fn refusal(request_id: &str, code: &str, message: &str) -> Value {
    json!({
        "type": "commandResult",
        "requestId": request_id,
        "ok": false,
        "error": { "code": code, "message": message },
    })
}
