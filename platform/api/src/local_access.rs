//! Local pairing and Local sessions over HTTP (ADR-0037, ADR-0039, NEM-126).
//! Every route here is unauthenticated: the Account's verified pairing token,
//! the Recovery Key or the Access Client's signing key is the proof. Bytes are
//! base64url without padding, as on the Relay wire.
//!
//! `POST /api/pairing/runs` with no `secret` starts a signed run (ADR-0039),
//! answered by `/pair`. Naming the `recoveryKey` secret starts a CPace run,
//! answered by `/exchange` and `/confirm`; its exchange carries the Account's
//! pairing token too.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::Error;
use nemu_home::pairing::exchange::{self, PairingClaims, PairingSecret};
use nemu_home::pairing::local_sessions::open_local_session;
use nemu_home::pairing::signed::{self, PairOutcome};
use nemu_home::relay_crypto::cpace::InitiatorMessage;
use nemu_home::relay_crypto::local_pairing::SealedPairRequest;
use nemu_home::relay_crypto::session::NONCE_LEN;
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_decode_32, b64url_encode};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartPairingBody {
    #[serde(default)]
    pub secret: Option<PairingSecret>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartPairingResponse {
    pub run_id: String,
    pub sid: String,
    pub controller_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExchangeBody {
    pub ya: String,
    pub ad_a: String,
    pub client_label: String,
    /// The Account's `nemu-pairing` token. The Account is taken from it, never
    /// from the client.
    pub pairing_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExchangeResponse {
    pub yb: String,
    pub ad_b: String,
    pub tag_b: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConfirmBody {
    pub tag_a: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfirmResponse {
    pub controller_id: String,
    pub access_client_id: String,
    pub membership_id: String,
    pub grant: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChallengeResponse {
    pub nonce: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OpenSessionBody {
    pub access_client_id: String,
    pub nonce: String,
    pub signature: String,
    /// The Access Client's fresh nonce, which a pair-again refusal is
    /// signed over.
    pub client_nonce: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenSessionResponse {
    pub session: String,
    pub expires_in_seconds: u64,
}

fn malformed(field: &str) -> Error {
    Error::bad_request(
        "invalid_pairing_message",
        format!("{field} is not valid base64url"),
    )
}

fn unregistered() -> Error {
    Error::service_unavailable(
        "controller_unregistered",
        "This Controller has not finished installing. Finish install first, then try again.",
    )
}

fn run_id(raw: &str) -> ApiResult<Uuid> {
    Uuid::parse_str(raw).map_err(|_| {
        Error::not_found(
            "pairing_run_not_found",
            "This pairing attempt expired. Start pairing again.",
        )
        .into()
    })
}

/// The sealed pair request's answer.
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub(crate) enum PairResponse {
    #[serde(rename_all = "camelCase")]
    Paired {
        controller_id: String,
        access_client_id: String,
        membership_id: String,
        grant: String,
    },
    /// A Member's (not an Owner's) new Access Client waits on `approval_id`.
    #[serde(rename_all = "camelCase")]
    AwaitingApproval {
        approval_id: String,
        expires_at: String,
    },
}

/// `POST /api/pairing/runs`: a signed start, or a CPace run when the body
/// names a `secret`.
pub(crate) async fn start(
    State(state): State<ApiState>,
    body: Option<Json<StartPairingBody>>,
) -> Response {
    match nemu_home::identity::is_registered(&state.home.db, &state.home.identity.controller_id)
        .await
    {
        Ok(true) => {}
        Ok(false) => return crate::error::ApiError::from(unregistered()).into_response(),
        Err(error) => return crate::error::ApiError::from(Error::internal(error)).into_response(),
    }
    let Some(secret) = body.and_then(|Json(body)| body.secret) else {
        return (StatusCode::CREATED, Json(signed::start(&state.home))).into_response();
    };
    let run = exchange::start_run(&state.home, secret);
    (
        StatusCode::CREATED,
        Json(StartPairingResponse {
            run_id: run.run_id.to_string(),
            sid: b64url_encode(&run.sid),
            controller_id: state.home.identity.controller_id.clone(),
        }),
    )
        .into_response()
}

/// `POST /api/pairing/runs/{runId}/pair`
pub(crate) async fn pair(
    State(state): State<ApiState>,
    Path(raw_run_id): Path<String>,
    Json(body): Json<SealedPairRequest>,
) -> ApiResult<Json<PairResponse>> {
    let run_id = run_id(&raw_run_id)?;
    match signed::pair(&state.home, run_id, &body).await? {
        PairOutcome::Paired(paired) => Ok(Json(PairResponse::Paired {
            controller_id: paired.controller_id,
            access_client_id: paired.access_client_id.to_string(),
            membership_id: paired.membership_id.to_string(),
            grant: paired.grant,
        })),
        PairOutcome::AwaitingApproval(created) => Ok(Json(PairResponse::AwaitingApproval {
            approval_id: created.approval_id,
            expires_at: created.expires_at.to_rfc3339(),
        })),
    }
}

/// `POST /api/pairing/runs/{runId}/exchange`
pub(crate) async fn exchange_keys(
    State(state): State<ApiState>,
    Path(raw_run_id): Path<String>,
    Json(body): Json<ExchangeBody>,
) -> ApiResult<Json<ExchangeResponse>> {
    let run_id = run_id(&raw_run_id)?;
    let message = InitiatorMessage {
        ya: b64url_decode_32(&body.ya).ok_or_else(|| malformed("ya"))?,
        ad_a: b64url_decode(&body.ad_a).ok_or_else(|| malformed("adA"))?,
    };
    let reply = exchange::exchange(
        &state.home,
        run_id,
        &message,
        PairingClaims {
            client_label: body.client_label,
            pairing_token: body.pairing_token,
        },
    )
    .await?;
    Ok(Json(ExchangeResponse {
        yb: b64url_encode(&reply.yb),
        ad_b: b64url_encode(&reply.ad_b),
        tag_b: b64url_encode(&reply.tag_b),
    }))
}

/// `POST /api/pairing/runs/{runId}/confirm`
pub(crate) async fn confirm(
    State(state): State<ApiState>,
    Path(raw_run_id): Path<String>,
    Json(body): Json<ConfirmBody>,
) -> ApiResult<Json<ConfirmResponse>> {
    let run_id = run_id(&raw_run_id)?;
    let tag_a = b64url_decode(&body.tag_a).ok_or_else(|| malformed("tagA"))?;
    let paired = exchange::confirm(&state.home, run_id, &tag_a).await?;
    Ok(Json(ConfirmResponse {
        controller_id: paired.controller_id,
        access_client_id: paired.access_client_id.to_string(),
        membership_id: paired.membership_id.to_string(),
        grant: paired.grant,
    }))
}

/// `POST /api/local-sessions/challenge`
pub(crate) async fn challenge(State(state): State<ApiState>) -> Json<ChallengeResponse> {
    Json(ChallengeResponse {
        nonce: b64url_encode(&state.home.local_sessions.issue_challenge()),
    })
}

/// `POST /api/local-sessions`
pub(crate) async fn open(
    State(state): State<ApiState>,
    Json(body): Json<OpenSessionBody>,
) -> ApiResult<(StatusCode, Json<OpenSessionResponse>)> {
    let bad = || {
        Error::bad_request(
            "invalid_request",
            "nonce, signature and clientNonce must be base64url",
        )
    };
    let nonce = b64url_decode(&body.nonce).ok_or_else(bad)?;
    let signature = b64url_decode(&body.signature).ok_or_else(bad)?;
    let client_nonce = b64url_decode(&body.client_nonce)
        .and_then(|bytes| <[u8; NONCE_LEN]>::try_from(bytes).ok())
        .ok_or_else(bad)?;
    let opened = open_local_session(
        &state.home,
        &body.access_client_id,
        &nonce,
        &signature,
        &client_nonce,
    )
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(OpenSessionResponse {
            session: opened.token,
            expires_in_seconds: opened.expires_in.as_secs(),
        }),
    ))
}
