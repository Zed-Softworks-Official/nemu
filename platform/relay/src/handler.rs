
use chrono::{DateTime, Utc};
use serde_json::{Value as JsonValue, json};
use tracing::warn;
use uuid::Uuid;

use crate::dispatch::{self, ControllerRequest};
pub use crate::open_links::LocalLinkId;
use crate::state::RelayState;
use crate::store;
use nemu_home::caller::AuthenticatedClient;
pub use nemu_home::identity::{
    IDENTITY_EPOCH_SETTING, INITIAL_IDENTITY_EPOCH, current_identity_epoch,
};
use nemu_home::pairing::access_clients::{find_access_client, touch_access_client};
use nemu_home::pairing::outbox::ConvexDeployment;
use nemu_home::pairing::tombstones::access_client_status;
use nemu_home::relay_crypto::envelope::{
    AccessClientStatus, RelayRejection, RequestHeader, RequestKeys, RequestPolicy, SealedRequest,
    SealedResponse, TOMBSTONED_ACCESS_CLIENT, UNKNOWN_ACCESS_CLIENT, open_request, reply_keys,
    seal_response,
};
use nemu_home::relay_requests::{self, Claim};
use nemu_protocol::relay_error;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestPath {
    LocalLink(LocalLinkId),
    Relay(ConvexDeployment),
}

impl RequestPath {
    pub const RELAY: Self = Self::Relay(ConvexDeployment::Production);

    pub fn is_relay(self) -> bool {
        matches!(self, Self::Relay(_))
    }
}

pub async fn handle_sealed_request(
    state: &RelayState,
    path: RequestPath,
    sealed: &SealedRequest,
) -> Option<SealedResponse> {
    match handle(state, path, sealed).await {
        Ok(reply) => reply,
        Err(error) => {
            warn!(%error, "relay request failed");
            reply_without_opening(state, sealed, &internal_error())
        }
    }
}

pub async fn handle_handshake(state: &RelayState, path: RequestPath, message: &[u8]) -> JsonValue {
    crate::handshake::handle(state, path, message).await
}

const LAST_SEEN_RESOLUTION: chrono::Duration = chrono::Duration::minutes(5);

struct Caller {
    auth: AuthenticatedClient,
    id: Uuid,
    last_seen_at: Option<DateTime<Utc>>,
}

async fn handle(
    state: &RelayState,
    path: RequestPath,
    sealed: &SealedRequest,
) -> Result<Option<SealedResponse>, String> {
    let identity_epoch = current_identity_epoch(&state.home).await?;
    let now_ms = u64::try_from(Utc::now().timestamp_millis()).unwrap_or(0);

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
    if !relay_requests::accept_counter(&state.home.db, caller.id, opened.header.counter).await? {
        return Ok(None);
    }
    if let RequestPath::LocalLink(link) = path {
        if !state.open_links.claim(link, caller.id) {
            return Ok(None);
        }
        state.open_links.heard(link);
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
        Claim::Retry(None) if action.is_command() => {
            Ok(dispatch::dispatch(state, &caller.auth, path, request, &ledger_id, action).await)
        }
        Claim::Retry(None) => Ok(dispatch::error_message(
            relay_error::OUTCOME_UNKNOWN,
            "This request did not finish, and it is not run twice. Check the Home, then try again.",
        )),
        Claim::New => {
            let command = action.is_command();
            let recovery_key = matches!(action, ControllerRequest::ReplaceRecoveryKey);
            let reply =
                dispatch::dispatch(state, &caller.auth, path, request, &ledger_id, action).await;
            if !command {
                relay_requests::save_outcome(
                    &state.home.db,
                    caller.id,
                    request_id,
                    ControllerRequest::outcome_to_store(recovery_key, &reply).to_string(),
                )
                .await?;
            }
            Ok(reply)
        }
    }
}

fn rejection_reply(
    rejection: RelayRejection,
    identity_epoch: u64,
    highest_counter: u64,
) -> Option<JsonValue> {
    let pair_again = "This device is no longer paired with this Home. Pair it again at home.";
    let (code, message, details) = match rejection {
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
