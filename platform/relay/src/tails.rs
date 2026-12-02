//! Service log tails (ADR-0042) on Local links. A `tailServiceLog` request
//! answers with the log's snapshot; each later line is a sealed push down
//! the link the request arrived on, under that request's push key, as a
//! capability watch's are. A tail ends when its Access Client ends it, when
//! the log stops, when its link closes, when its Access Client is revoked,
//! or after [`TAIL_IDLE`] without a request from its client on the link. It
//! never moves to the Relay.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast::error::RecvError;
use tokio::task::JoinHandle;
use tracing::warn;
use uuid::Uuid;

use crate::local_links::LocalLinkId;
use crate::state::RelayState;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::pairing::tombstones::access_client_status;
use nemu_home::relay_crypto::envelope::{
    AccessClientStatus, RequestHeader, RequestKeys, seal_push,
};
use nemu_home::service_log::{LiveTail, ServiceLogRequest, start_service_log_tail};

/// A tail ends once its client sends nothing on its link for this long.
pub(crate) const TAIL_IDLE: Duration = Duration::from_secs(30 * 60);

/// A tail is named by its Access Client and its request's requestId.
type TailKey = (Uuid, String);

/// The running tails. Memory only: a restart ends them with their links.
#[derive(Default)]
pub struct ServiceLogTails {
    running: Mutex<HashMap<TailKey, JoinHandle<()>>>,
}

impl ServiceLogTails {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<TailKey, JoinHandle<()>>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Ends the tail `request_id` names, and answers once its log is
    /// released. Ending one that already ended is not an error.
    pub(crate) async fn end(&self, access_client_id: Uuid, request_id: &str) -> JsonValue {
        let tail = self
            .lock()
            .remove(&(access_client_id, request_id.to_string()));
        if let Some(tail) = tail {
            tail.abort();
            let _ = tail.await;
        }
        ended(request_id, "closed")
    }
}

/// Starts a tail on `link` and answers with its snapshot, or the refusal.
pub(crate) async fn start(
    state: &RelayState,
    auth: &AuthenticatedClient,
    link: LocalLinkId,
    request: (&RequestHeader, &RequestKeys),
    log: ServiceLogRequest,
) -> Result<JsonValue, nemu_home::Error> {
    let (header, keys) = request;
    let tail = start_service_log_tail(&state.home, auth, log).await?;
    let request_id = header.request_id.clone();
    let reply = json!({
        "type": "serviceLogTailStarted",
        "requestId": request_id,
        "lines": tail.snapshot.lines,
        "truncated": tail.snapshot.truncated,
    });
    let key = (auth.access_client_id, request_id);
    let tails = Arc::clone(&state.service_log_tails);
    let mut running = tails.lock();
    let task = tokio::spawn(stream(
        state.clone(),
        link,
        (header.clone(), keys.clone()),
        tail,
        key.clone(),
    ));
    if let Some(replaced) = running.insert(key, task) {
        replaced.abort();
    }
    Ok(reply)
}

/// Pushes the tail's lines down `link` until it ends, then forgets it.
async fn stream(
    state: RelayState,
    link: LocalLinkId,
    (header, keys): (RequestHeader, RequestKeys),
    mut tail: LiveTail,
    key: TailKey,
) {
    let mut revocations = state.home.revocations.subscribe();
    let link_closed = state.local_links.closed(link);
    tokio::pin!(link_closed);
    let mut counter = 0;
    let mut push = |message: JsonValue| {
        counter += 1;
        seal_push(
            &header,
            &keys,
            counter,
            message.to_string().as_bytes(),
            &state.home.identity.keypair.signing_key,
        )
        .is_ok_and(|sealed| state.local_links.send(link, sealed))
    };
    while let Some(heard_at) = state.open_links.heard_at(link) {
        tokio::select! {
            () = &mut link_closed => break,
            () = tokio::time::sleep_until(heard_at + TAIL_IDLE) => {
                if state.open_links.heard_at(link) == Some(heard_at) {
                    push(ended(&key.1, "idle"));
                    break;
                }
            }
            revoked = revocations.recv() => match revoked {
                Ok(id) if id == key.0 => break,
                Ok(_) => {}
                Err(RecvError::Lagged(_)) if !still_active(&state, key.0).await => break,
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => break,
            },
            line = tail.lines.recv() => {
                let Some(line) = line else {
                    push(ended(&key.1, "closed"));
                    break;
                };
                let line = json!({ "type": "serviceLogLine", "requestId": key.1, "line": line });
                if !push(line) {
                    break;
                }
            }
        }
    }
    state.service_log_tails.lock().remove(&key);
}

/// Revocations were missed: whether the database still serves the tail's
/// Access Client. A failed check ends the tail; its client can start it again.
async fn still_active(state: &RelayState, access_client_id: Uuid) -> bool {
    match access_client_status(&state.home.db, &access_client_id.to_string()).await {
        Ok(status) => matches!(status, AccessClientStatus::Active { .. }),
        Err(error) => {
            warn!(%error, "service log tail check failed; ending the tail");
            false
        }
    }
}

fn ended(request_id: &str, reason: &str) -> JsonValue {
    json!({ "type": "serviceLogTailEnded", "requestId": request_id, "reason": reason })
}
