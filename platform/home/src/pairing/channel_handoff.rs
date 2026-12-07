
use serde::{Deserialize, Serialize};

use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::require_active_member;
use crate::pairing::exchange::{PairedAccessClient, bind_access_client};
use crate::pairing::signed::verify_account;
use crate::relay_crypto::controller_encryption_key::{SignedEncryptionKey, sign_encryption_key};
use crate::relay_crypto::public_keys::{acceptable_encryption_key, acceptable_signing_key};
use crate::relay_crypto::wire::b64url_decode_32;
use crate::state::Home;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Dashboard {
    Stable,
    Canary,
}

impl Dashboard {
    fn label(self) -> &'static str {
        match self {
            Self::Stable => "Stable dashboard",
            Self::Canary => "Canary dashboard",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelHandoff {
    pub dashboard: Dashboard,
    pub pairing_token: String,
    pub signing_key: String,
    pub encryption_key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApprovedChannelHandoff {
    #[serde(flatten)]
    pub paired: PairedAccessClient,
    #[serde(flatten)]
    pub encryption_key: SignedEncryptionKey,
}

fn unusable_keys() -> Error {
    Error::bad_request(
        "invalid_access_client_keys",
        "The new Access Client's public keys are not usable",
    )
}

fn public_key(text: &str, acceptable: fn(&[u8; 32]) -> bool) -> Result<[u8; 32]> {
    b64url_decode_32(text)
        .filter(acceptable)
        .ok_or_else(unusable_keys)
}

pub async fn approve_channel_handoff(
    state: &Home,
    auth: &AuthenticatedClient,
    handoff: ChannelHandoff,
) -> Result<ApprovedChannelHandoff> {
    let approver = require_active_member(state, auth).await?;
    let signing_key = public_key(&handoff.signing_key, acceptable_signing_key)?;
    let encryption_key = public_key(&handoff.encryption_key, acceptable_encryption_key)?;
    let account = verify_account(state, &handoff.pairing_token).await?;
    if approver.user_id.as_deref() != Some(account.subject.as_str()) {
        return Err(Error::forbidden(
            "channel_handoff_other_account",
            "A Channel handoff pairs only the approver's own Account",
        ));
    }
    let paired = bind_access_client(
        state,
        &approver,
        handoff.dashboard.label(),
        signing_key,
        encryption_key,
        serde_json::json!({
            "channel_handoff": {
                "dashboard": handoff.dashboard,
                "approverAccessClientId": auth.access_client_id,
            },
        }),
    )
    .await?;
    Ok(ApprovedChannelHandoff {
        paired,
        encryption_key: sign_encryption_key(
            &state.identity.keypair.signing_key,
            &state.identity.controller_id,
            &state.identity.encryption_key.public_key,
        ),
    })
}
