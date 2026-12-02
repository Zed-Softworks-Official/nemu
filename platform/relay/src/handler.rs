//! Core's handler for sealed requests (ADR-0001, NEM-129, ADR-0044).
//!
//! A request arrives as a [`SealedRequest`] on a [`RequestPath`]: the Relay
//! mailbox or a Local link. The path only decides which actions may run
//! ([`dispatch::parse_action`]); everything else is the same on both. Before
//! anything is decrypted, [`open_request`] rejects, in order: a wrong Home, a
//! retired identity epoch, an expired envelope (60 seconds of clock skew), an
//! unknown or tombstoned Access Client, a bad signature, and a counter that
//! is outside the window or already seen. The handler then persists the
//! Access Client's replay window, runs the action as that Access Client, and
//! seals and signs the reply with the key exported from the request.
//!
//! Every write's reply is stored under `(accessClientId, requestId)` for 24
//! hours, so a retry returns it without running again; a different body
//! under the same requestId is refused. Reads store nothing.
//!
//! A request refused before decryption is still answered, sealed to the
//! request's own HPKE encapsulation and signed, so the Access Client learns
//! why (pair again, re-address to the current epoch, or move its counter
//! past the window) and nobody else can read the answer. Every reply binds
//! the request exactly as received, so a reply to a request Convex rewrote
//! never answers the one its Access Client sent. A malformed envelope, one
//! for another Controller, or one with a bad signature is dropped.

use chrono::{DateTime, Utc};
use serde_json::{Value as JsonValue, json};
use tracing::warn;
use uuid::Uuid;

use crate::dispatch::{self, ControllerRequest};
pub use crate::local_links::LocalLinkId;
use crate::state::RelayState;
use crate::store;
use nemu_home::caller::AuthenticatedClient;
pub use nemu_home::identity::{
    IDENTITY_EPOCH_SETTING, INITIAL_IDENTITY_EPOCH, current_identity_epoch,
};
use nemu_home::pairing::access_clients::{find_access_client, touch_access_client};
use nemu_home::pairing::tombstones::access_client_status;
use nemu_home::relay_crypto::envelope::{
    AccessClientStatus, RelayRejection, RequestHeader, RequestKeys, RequestPolicy, SealedRequest,
    SealedResponse, TOMBSTONED_ACCESS_CLIENT, UNKNOWN_ACCESS_CLIENT, open_request, reply_keys,
    seal_response,
};
use nemu_home::relay_requests::{self, Claim};
use nemu_protocol::relay_error;

/// The path a sealed request arrived on. A push for its Access Client goes
/// down an open Local link if it has one, otherwise over the Relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestPath {
    /// A direct connection over the Home network.
    LocalLink(LocalLinkId),
    /// The Relay mailbox in Convex.
    Relay,
}

/// Handles one sealed request that arrived on `path`. Returns the sealed
/// reply to send back on it, or `None` when the request is dropped.
pub async fn handle_sealed_request(
    state: &RelayState,
    path: RequestPath,
    sealed: &SealedRequest,
) -> Option<SealedResponse> {
    let link = match path {
        RequestPath::LocalLink(link) => Some(link),
        RequestPath::Relay => None,
    };
    handle_on(state, path, link, sealed).await
}

/// Handles one sealed request that arrived on Local link `link`, which
/// counts as `path`. The first Access Client authenticated on the link
/// claims it, and a client past its link limit has the link closed and the
/// request dropped.
pub(crate) async fn handle_link_request(
    state: &RelayState,
    link: LocalLinkId,
    path: RequestPath,
    sealed: &SealedRequest,
) -> Option<SealedResponse> {
    handle_on(state, path, Some(link), sealed).await
}

async fn handle_on(
    state: &RelayState,
    path: RequestPath,
    link: Option<LocalLinkId>,
    sealed: &SealedRequest,
) -> Option<SealedResponse> {
    match handle(state, path, link, sealed).await {
        Ok(reply) => reply,
        Err(error) => {
            // The error never carries envelope contents.
            warn!(%error, "relay request failed");
            reply_without_opening(state, sealed, &internal_error())
        }
    }
}

/// Handles one pairing handshake message that arrived on `path`, from a
/// client with no Access grant yet, and returns the reply. It isn't sealed,
/// and runs only on a Local link ([`crate::handshake`]).
pub async fn handle_handshake(state: &RelayState, path: RequestPath, message: &[u8]) -> JsonValue {
    crate::handshake::handle(state, path, message).await
}

/// How stale an Access Client's last-seen time may get before a request
/// moves it, so a busy client doesn't write it on every request.
const LAST_SEEN_RESOLUTION: chrono::Duration = chrono::Duration::minutes(5);

struct Caller {
    auth: AuthenticatedClient,
    id: Uuid,
    last_seen_at: Option<DateTime<Utc>>,
}

async fn handle(
    state: &RelayState,
    path: RequestPath,
    link: Option<LocalLinkId>,
    sealed: &SealedRequest,
) -> Result<Option<SealedResponse>, String> {
    let identity_epoch = current_identity_epoch(&state.home).await?;
    let now_ms = u64::try_from(Utc::now().timestamp_millis()).unwrap_or(0);

    // Looked up first because `open_request` takes the answer; it is used
    // only after the Home, epoch, and expiry checks pass.
    let (status, caller) = lookup(state, &sealed.header.access_client_id).await?;
    let window = match &caller {
        Some(caller) => relay_requests::load_window(&state.home.db, caller.id).await?,
        None => Default::default(),
    };

    let policy = RequestPolicy {
        controller_id: &state.home.identity.controller_id,
        identity_epoch,
        now_ms,
    };
    let opened = match open_request(
        sealed,
        &state.home.identity.encryption_key.secret_key,
        &policy,
        |_| status,
        &window,
    ) {
        Ok(opened) => opened,
        Err(rejection) => {
            let Some(reply) = rejection_reply(rejection, identity_epoch, window.highest) else {
                return Ok(None);
            };
            return Ok(reply_without_opening(state, sealed, &reply));
        }
    };
    let Some(caller) = caller else {
        return Ok(None);
    };
    if let Some(link) = link {
        if !state.open_links.claim(link, caller.id) {
            return Ok(None);
        }
        state.open_links.heard(link);
    }
    if !relay_requests::accept_counter(&state.home.db, caller.id, opened.header.counter).await? {
        // Another delivery of this request took its counter first.
        return Ok(None);
    }
    let now = Utc::now();
    if caller
        .last_seen_at
        .is_none_or(|seen| now - seen >= LAST_SEEN_RESOLUTION)
    {
        touch_access_client(&state.home.db, caller.id, now).await?;
    }

    let reply = match dispatch::parse_action(&opened.plaintext, path) {
        Ok(action) => {
            run(
                state,
                &caller,
                path,
                (&opened.header, &opened.keys),
                &opened.plaintext,
                action,
            )
            .await?
        }
        Err(rejection) => dispatch::rejection_reply(&rejection),
    };
    Ok(seal(state, sealed, &opened.keys, &reply))
}

/// The Access Client's status for `open_request`, and the caller to run its
/// action as. Tombstones (NEM-127) win over a live row.
async fn lookup(
    state: &RelayState,
    access_client_id: &str,
) -> Result<(AccessClientStatus, Option<Caller>), String> {
    let status = access_client_status(&state.home.db, access_client_id).await?;
    let AccessClientStatus::Active { .. } = status else {
        return Ok((status, None));
    };
    let Ok(id) = Uuid::parse_str(access_client_id) else {
        return Ok((AccessClientStatus::Unknown, None));
    };
    let Some((access_client, member)) = find_access_client(&state.home.db, id).await? else {
        return Ok((AccessClientStatus::Unknown, None));
    };
    // Same caller as over LAN, so every handler authorizes it the same way.
    // The role is read from the Membership on every request.
    let last_seen_at = access_client.last_seen_at;
    let auth = AuthenticatedClient {
        access_client_id: access_client.id,
        label: access_client.label,
        user_id: member.user_id,
    };
    Ok((
        status,
        Some(Caller {
            auth,
            id,
            last_seen_at,
        }),
    ))
}

/// Runs the action, answering a write's retry from its stored outcome.
async fn run(
    state: &RelayState,
    caller: &Caller,
    path: RequestPath,
    request: (&RequestHeader, &RequestKeys),
    plaintext: &[u8],
    action: ControllerRequest,
) -> Result<JsonValue, String> {
    let request_id = request.0.request_id.as_str();
    let ledger_id = store::command_ledger_id(caller.id, request_id);
    if action.is_read() {
        return Ok(
            dispatch::dispatch(state, &caller.auth, path, request, &ledger_id, action).await,
        );
    }

    let claim = relay_requests::claim(
        &state.home.db,
        caller.id,
        request_id,
        store::body_hash(plaintext),
        Utc::now(),
    )
    .await?;
    match claim {
        Claim::Mismatch => Ok(dispatch::error_message(
            relay_error::REQUEST_ID_REUSED,
            "This request ID was already used for a different request.",
        )),
        Claim::Retry(Some(stored)) => {
            serde_json::from_str(&stored).map_err(|e| format!("stored outcome unreadable: {e}"))
        }
        // A Command's outcome lives in the Command ledger, which answers its
        // retry without dispatching again.
        Claim::Retry(None) if action.is_command() => {
            Ok(dispatch::dispatch(state, &caller.auth, path, request, &ledger_id, action).await)
        }
        Claim::Retry(None) => Ok(dispatch::error_message(
            relay_error::OUTCOME_UNKNOWN,
            "This request did not finish, and it is not run twice. Check the Home, then try again.",
        )),
        Claim::New => {
            let command = action.is_command();
            let reply =
                dispatch::dispatch(state, &caller.auth, path, request, &ledger_id, action).await;
            if !command {
                relay_requests::save_outcome(
                    &state.home.db,
                    caller.id,
                    request_id,
                    reply.to_string(),
                )
                .await?;
            }
            Ok(reply)
        }
    }
}

/// The reply to a request refused before decryption, or `None` to drop it.
fn rejection_reply(
    rejection: RelayRejection,
    identity_epoch: u64,
    highest_counter: u64,
) -> Option<JsonValue> {
    let pair_again = "This device is no longer paired with this Home. Pair it again at home.";
    let (code, message, details) = match rejection {
        // Not ours, or not a request: nothing to answer. A bad signature is
        // not answered either: anyone can flip a byte in the mailbox, so the
        // Access Client could not tell whose mistake it was, and a signed
        // refusal must never be something Convex can earn for it.
        RelayRejection::Malformed
        | RelayRejection::WrongController
        | RelayRejection::MismatchedHeader
        | RelayRejection::BadSignature
        | RelayRejection::DecryptFailed => return None,
        RelayRejection::RetiredEpoch => (
            relay_error::RETIRED_EPOCH,
            "This Home's Controller changed. Try again.",
            Some(json!({ "identityEpoch": identity_epoch })),
        ),
        RelayRejection::Expired => (
            relay_error::REQUEST_EXPIRED,
            "This request arrived too late, so nothing changed. Check that this device's clock is right, then try again.",
            None,
        ),
        RelayRejection::UnknownAccessClient => (UNKNOWN_ACCESS_CLIENT, pair_again, None),
        RelayRejection::TombstonedAccessClient => (TOMBSTONED_ACCESS_CLIENT, pair_again, None),
        RelayRejection::Replayed | RelayRejection::OutsideWindow => (
            if rejection == RelayRejection::Replayed {
                relay_error::REPLAYED
            } else {
                relay_error::OUTSIDE_WINDOW
            },
            "This request was already used. Try again.",
            Some(json!({ "highestCounter": highest_counter })),
        ),
    };
    let mut reply = dispatch::error_message(code, message);
    if let Some(details) = details {
        reply["error"]["details"] = details;
    }
    Some(reply)
}

fn internal_error() -> JsonValue {
    dispatch::error_message(
        relay_error::INTERNAL_ERROR,
        "The Controller could not handle this request.",
    )
}

/// Seals `reply` to `request`, bound to it exactly as received.
fn seal(
    state: &RelayState,
    request: &SealedRequest,
    keys: &RequestKeys,
    reply: &JsonValue,
) -> Option<SealedResponse> {
    seal_response(
        request,
        keys,
        reply.to_string().as_bytes(),
        &state.home.identity.keypair.signing_key,
    )
    .ok()
}

/// Seals `reply` to a request that was not opened.
fn reply_without_opening(
    state: &RelayState,
    sealed: &SealedRequest,
    reply: &JsonValue,
) -> Option<SealedResponse> {
    let keys = reply_keys(sealed, &state.home.identity.encryption_key.secret_key).ok()?;
    seal(state, sealed, &keys, reply)
}

#[cfg(test)]
#[path = "handler_tests/mod.rs"]
mod tests;
