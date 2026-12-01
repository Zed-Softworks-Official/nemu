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
use tokio::time::Instant;

/// Tails end after the client sends nothing on their WebSocket for this long.
pub(crate) const TAIL_IDLE: Duration = Duration::from_secs(30 * 60);

/// The Service log tails one WebSocket runs, by `requestId`. Dropping it
/// ends them all.
pub(crate) struct SocketTails {
    running: HashMap<String, LiveTail>,
    outgoing: VecDeque<Value>,
    last_activity: Instant,
}

impl SocketTails {
    pub(crate) fn new() -> Self {
        Self {
            running: HashMap::new(),
            outgoing: VecDeque::new(),
            last_activity: Instant::now(),
        }
    }

    /// The client sent something, so its tails aren't idle.
    pub(crate) fn touch(&mut self) {
        self.last_activity = Instant::now();
    }

    /// Starts a tail and returns the reply: its snapshot, or the refusal.
    pub(crate) async fn start(
        &mut self,
        home: &Home,
        auth: &AuthenticatedClient,
        request_id: String,
        request: ServiceLogRequest,
    ) -> Value {
        if self.running.contains_key(&request_id) {
            return refusal(
                &request_id,
                "tail_already_running",
                "A tail with this requestId is already running on this socket.",
            );
        }
        match start_service_log_tail(home, auth, request).await {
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
        }
    }

    /// Ends the client's tail. `None` when no such tail runs.
    pub(crate) fn end(&mut self, request_id: &str) -> Option<Value> {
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
            if self.running.is_empty() {
                return std::future::pending().await;
            }
            tokio::select! {
                () = tokio::time::sleep_until(self.last_activity + TAIL_IDLE) => {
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
                }) => {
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
