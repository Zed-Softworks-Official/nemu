
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};

use super::wire::{MAX_SAFE_INTEGER, b64url_decode_64, b64url_encode, lv_cat, u64_be};

const PROJECTION_LABEL: &[u8] = b"nemu-membership-routing-v3";
const MAX_ID_BYTES: usize = 256;
pub(crate) const MAX_ROUTED_ACCESS_CLIENTS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MembershipRoutingState {
    Active,
    Ended,
}

impl MembershipRoutingState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            MembershipRoutingState::Active => "active",
            MembershipRoutingState::Ended => "ended",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MembershipRoutingRole {
    Owner,
    Member,
}

impl MembershipRoutingRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            MembershipRoutingRole::Owner => "owner",
            MembershipRoutingRole::Member => "member",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MembershipProjection {
    pub controller_id: String,
    pub identity_epoch: u64,
    pub membership_id: String,
    pub account_id: String,
    pub state: MembershipRoutingState,
    pub role: MembershipRoutingRole,
    pub sequence: u64,
    pub access_client_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedMembershipProjection {
    pub(crate) projection: MembershipProjection,
    pub(crate) signature: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ProjectionRejection {
    #[error("malformed")]
    Malformed,
    #[error("bad_signature")]
    BadSignature,
    #[error("wrong_controller")]
    WrongController,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_BYTES
}

impl MembershipProjection {
    pub(crate) fn encode(&self) -> Vec<u8> {
        lv_cat(&[
            PROJECTION_LABEL,
            self.controller_id.as_bytes(),
            &u64_be(self.identity_epoch),
            self.membership_id.as_bytes(),
            self.account_id.as_bytes(),
            self.state.as_str().as_bytes(),
            self.role.as_str().as_bytes(),
            &u64_be(self.sequence),
            &lv_cat(
                &self
                    .access_client_ids
                    .iter()
                    .map(|id| id.as_bytes())
                    .collect::<Vec<_>>(),
            ),
        ])
    }

    fn well_formed(&self) -> bool {
        valid_id(&self.controller_id)
            && valid_id(&self.membership_id)
            && valid_id(&self.account_id)
            && (1..=MAX_SAFE_INTEGER).contains(&self.identity_epoch)
            && (1..=MAX_SAFE_INTEGER).contains(&self.sequence)
            && self.access_client_ids.len() <= MAX_ROUTED_ACCESS_CLIENTS
            && self.access_client_ids.iter().all(|id| valid_id(id))
            && (self.state == MembershipRoutingState::Active || self.access_client_ids.is_empty())
    }
}

pub(crate) fn sign_projection(
    projection: MembershipProjection,
    controller_signing_key: &SigningKey,
) -> Result<SignedMembershipProjection, ProjectionRejection> {
    if !projection.well_formed() {
        return Err(ProjectionRejection::Malformed);
    }
    let signature = controller_signing_key.sign(&projection.encode()).to_bytes();
    Ok(SignedMembershipProjection {
        projection,
        signature: b64url_encode(&signature),
    })
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn verify_projection(
    signed: &SignedMembershipProjection,
    controller_id: &str,
    controller_signing_key: &[u8; 32],
) -> Result<MembershipProjection, ProjectionRejection> {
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
