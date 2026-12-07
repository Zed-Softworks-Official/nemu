
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};

use super::projection::ProjectionRejection;
use super::wire::{MAX_SAFE_INTEGER, b64url_encode, lv_cat, u64_be};

const INVITATION_LABEL: &[u8] = b"nemu-invitation-v1";
const MAX_ID_BYTES: usize = 256;
const MAX_EMAIL_BYTES: usize = 320;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InvitationState {
    Pending,
    Revoked,
    Accepted,
}

impl InvitationState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            InvitationState::Pending => "pending",
            InvitationState::Revoked => "revoked",
            InvitationState::Accepted => "accepted",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(InvitationState::Pending),
            "revoked" => Some(InvitationState::Revoked),
            "accepted" => Some(InvitationState::Accepted),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvitationProjection {
    pub(crate) controller_id: String,
    pub identity_epoch: u64,
    pub invitation_id: String,
    pub email: String,
    pub state: InvitationState,
    pub sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedInvitationProjection {
    pub(crate) projection: InvitationProjection,
    pub(crate) signature: String,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_BYTES
}

fn normalized_email(email: &str) -> bool {
    email.len() <= MAX_EMAIL_BYTES
        && email == email.trim().to_lowercase()
        && !email.chars().any(char::is_whitespace)
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty() && !domain.is_empty() && !domain.contains('@')
        })
}

impl InvitationProjection {
    pub(crate) fn encode(&self) -> Vec<u8> {
        lv_cat(&[
            INVITATION_LABEL,
            self.controller_id.as_bytes(),
            &u64_be(self.identity_epoch),
            self.invitation_id.as_bytes(),
            self.email.as_bytes(),
            self.state.as_str().as_bytes(),
            &u64_be(self.sequence),
        ])
    }

    fn well_formed(&self) -> bool {
        valid_id(&self.controller_id)
            && valid_id(&self.invitation_id)
            && normalized_email(&self.email)
            && (1..=MAX_SAFE_INTEGER).contains(&self.identity_epoch)
            && (1..=MAX_SAFE_INTEGER).contains(&self.sequence)
    }
}

pub(crate) fn sign_invitation(
    projection: InvitationProjection,
    controller_signing_key: &SigningKey,
) -> Result<SignedInvitationProjection, ProjectionRejection> {
    if !projection.well_formed() {
        return Err(ProjectionRejection::Malformed);
    }
    let signature = controller_signing_key.sign(&projection.encode()).to_bytes();
    Ok(SignedInvitationProjection {
        projection,
        signature: b64url_encode(&signature),
    })
}

#[cfg(any(test, feature = "test-support"))]
pub fn verify_invitation(
    signed: &SignedInvitationProjection,
    controller_id: &str,
    controller_signing_key: &[u8; 32],
) -> Result<InvitationProjection, ProjectionRejection> {
    use ed25519_dalek::{Signature, VerifyingKey};

    use super::wire::b64url_decode_64;

    let projection = &signed.projection;
    if !projection.well_formed() {
        return Err(ProjectionRejection::Malformed);
    }
    let signature = b64url_decode_64(&signed.signature).ok_or(ProjectionRejection::Malformed)?;
    let key = VerifyingKey::from_bytes(controller_signing_key)
        .map_err(|_| ProjectionRejection::BadSignature)?;
    key.verify_strict(&projection.encode(), &Signature::from_bytes(&signature))
        .map_err(|_| ProjectionRejection::BadSignature)?;
    if projection.controller_id != controller_id {
        return Err(ProjectionRejection::WrongController);
    }
    Ok(projection.clone())
}
