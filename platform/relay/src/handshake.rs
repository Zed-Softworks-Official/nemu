use serde::Deserialize;
use serde_json::{Value as JsonValue, json};
use uuid::Uuid;

use crate::dispatch::{api_error_message, error_message};
use crate::handler::RequestPath;
use crate::state::RelayState;
use nemu_home::Error;
use nemu_home::home_backups;
use nemu_home::pairing::approvals::{self, ApprovalStatus};
use nemu_home::pairing::exchange::{self, PairedAccessClient, PairingClaims, PairingSecret};
use nemu_home::pairing::signed::{self, PairOutcome};
use nemu_home::relay_crypto::cpace::InitiatorMessage;
use nemu_home::relay_crypto::local_pairing::{
    SealedPairRequest, SealedRecoveryToken, SealedRestoreKey,
};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_decode_32, b64url_encode};
use nemu_protocol::relay_error;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Handshake {
    #[serde(rename_all = "camelCase")]
    StartPairing {
        #[serde(default)]
        secret: Option<PairingSecret>,
    },
    Pair {
        request: SealedPairRequest,
    },
    #[serde(rename_all = "camelCase")]
    ExchangePairingKeys {
        run_id: String,
        ya: String,
        ad_a: String,
        client_label: String,
        sealed_token: SealedRecoveryToken,
    },
    #[serde(rename_all = "camelCase")]
    ConfirmPairing {
        run_id: String,
        tag_a: String,
    },
    #[serde(rename_all = "camelCase")]
    GetApprovalStatus {
        approval_id: String,
    },
    #[serde(rename_all = "camelCase")]
    BeginHomeRestore {
        run_id: String,
        #[serde(default)]
        sealed_key: Option<SealedRestoreKey>,
        #[serde(default)]
        previous_controller_retired: bool,
    },
    #[serde(rename_all = "camelCase")]
    UploadHomeRestorePiece {
        upload_id: String,
        offset: u64,
        data: String,
        #[serde(default)]
        last: bool,
    },
    GetHomeRestoreOutcome,
    #[serde(rename_all = "camelCase")]
    BeginHomeCloudRestore {
        run_id: String,
        #[serde(default)]
        sealed_key: Option<SealedRestoreKey>,
        #[serde(default)]
        previous_controller_retired: bool,
        download_url: String,
    },
    GetHomeCloudRestoreProgress,
}

pub(crate) async fn handle(state: &RelayState, path: RequestPath, message: &[u8]) -> JsonValue {
    if path.is_relay() {
        return error_message(
            relay_error::NEEDS_LOCAL_LINK,
            "Pairing needs this device on the Home network.",
        );
    }
    let Ok(handshake) = serde_json::from_slice::<Handshake>(message) else {
        return error_message(
            relay_error::PROTOCOL_MISMATCH,
            "This Controller cannot read the pairing message.",
        );
    };
    run(state, handshake)
        .await
        .unwrap_or_else(|error| api_error_message(&error))
}

async fn run(state: &RelayState, handshake: Handshake) -> Result<JsonValue, Error> {
    let home = &state.home;
    match handshake {
        Handshake::StartPairing { secret } => {
            if !nemu_home::identity::is_registered(&home.db, &home.identity.controller_id)
                .await
                .map_err(Error::internal)?
            {
                return Err(unregistered());
            }
            Ok(match secret {
                None => typed("signedPairingStart", signed::start(home)),
                Some(secret) => {
                    let run = exchange::start_run(home, secret);
                    json!({
                        "type": "recoveryPairingStart",
                        "runId": run.run_id.to_string(),
                        "sid": b64url_encode(&run.sid),
                        "controllerId": home.identity.controller_id,
                        "start": run.start,
                    })
                }
            })
        }
        Handshake::Pair { request } => {
            let run_id = run_id(&request.run_id)?;
            let PairOutcome {
                paired,
                recovery_key,
            } = signed::pair(home, run_id, &request).await?;
            let mut reply = paired_body(&paired);
            reply["type"] = json!("pairOutcome");
            reply["outcome"] = json!("paired");
            if let Some(sealed) = recovery_key {
                reply["recoveryKey"] = json!(b64url_encode(&sealed));
            }
            Ok(reply)
        }
        Handshake::ExchangePairingKeys {
            run_id: raw_run_id,
            ya,
            ad_a,
            client_label,
            sealed_token,
        } => {
            let message = InitiatorMessage {
                ya: b64url_decode_32(&ya).ok_or_else(|| malformed("ya"))?,
                ad_a: b64url_decode(&ad_a).ok_or_else(|| malformed("adA"))?,
            };
            let claims = PairingClaims {
                client_label,
                sealed_token,
            };
            let reply = exchange::exchange(home, run_id(&raw_run_id)?, &message, claims).await?;
            Ok(json!({
                "type": "pairingKeys",
                "yb": b64url_encode(&reply.yb),
                "adB": b64url_encode(&reply.ad_b),
                "tagB": b64url_encode(&reply.tag_b),
            }))
        }
        Handshake::ConfirmPairing { run_id: raw, tag_a } => {
            let tag_a = b64url_decode(&tag_a).ok_or_else(|| malformed("tagA"))?;
            let paired = exchange::confirm(home, run_id(&raw)?, &tag_a).await?;
            let mut reply = paired_body(&paired);
            reply["type"] = json!("paired");
            Ok(reply)
        }
        Handshake::GetApprovalStatus { approval_id } => {
            let mut reply = match approvals::status(home, &approval_id).await? {
                ApprovalStatus::Pending { expires_at } => {
                    json!({ "state": "pending", "expiresAt": expires_at.to_rfc3339() })
                }
                ApprovalStatus::Approved {
                    access_client_id,
                    membership_id,
                    grant,
                } => {
                    let mut approved = paired_body(&PairedAccessClient {
                        controller_id: home.identity.controller_id.clone(),
                        access_client_id,
                        membership_id,
                        grant,
                    });
                    approved["state"] = json!("approved");
                    approved
                }
                ApprovalStatus::Denied => json!({ "state": "denied" }),
                ApprovalStatus::Expired => json!({ "state": "expired" }),
            };
            reply["type"] = json!("approvalStatus");
            Ok(reply)
        }
        Handshake::BeginHomeRestore {
            run_id: raw,
            sealed_key,
            previous_controller_retired,
        } => {
            let supplied = signed::restore_key_from_run(home, run_id(&raw)?, sealed_key.as_ref())?;
            Ok(typed(
                "restoreUpload",
                home_backups::begin_home_restore(home, supplied, previous_controller_retired)
                    .await?,
            ))
        }
        Handshake::UploadHomeRestorePiece {
            upload_id,
            offset,
            data,
            last,
        } => Ok(typed(
            "restoreProgress",
            home_backups::upload_restore_piece(home, None, &upload_id, offset, &data, last).await?,
        )),
        Handshake::GetHomeRestoreOutcome => Ok(json!({
            "type": "restoreOutcome",
            "restore": home_backups::home_restore_outcome(home).await?,
        })),
        Handshake::BeginHomeCloudRestore {
            run_id: raw,
            sealed_key,
            previous_controller_retired,
            download_url,
        } => {
            let supplied = signed::restore_key_from_run(home, run_id(&raw)?, sealed_key.as_ref())?;
            Ok(json!({
                "type": "cloudRestoreProgress",
                "progress": nemu_home::cloud_backups::begin_home_cloud_restore(
                    home,
                    supplied,
                    previous_controller_retired,
                    &download_url,
                )
                .await?,
            }))
        }
        Handshake::GetHomeCloudRestoreProgress => Ok(json!({
            "type": "cloudRestoreProgress",
            "progress": nemu_home::cloud_backups::home_restore_progress(home).await?,
        })),
    }
}

fn typed(message_type: &str, body: impl serde::Serialize) -> JsonValue {
    let mut body = serde_json::to_value(body).unwrap_or_else(|_| json!({}));
    body["type"] = json!(message_type);
    body
}

fn paired_body(paired: &PairedAccessClient) -> JsonValue {
    json!({
        "controllerId": paired.controller_id,
        "accessClientId": paired.access_client_id.to_string(),
        "membershipId": paired.membership_id.to_string(),
        "grant": paired.grant,
    })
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

fn run_id(raw: &str) -> Result<Uuid, Error> {
    Uuid::parse_str(raw).map_err(|_| {
        Error::not_found(
            "pairing_run_not_found",
            "This pairing attempt expired. Start pairing again.",
        )
    })
}
