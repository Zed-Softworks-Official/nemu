//! The caller's Membership role and the Controller's features for the current
//! session.
//!
//! Clients use the role and features only to decide what to show. Every operation still
//! checks its own permission in Core (ADR-0005). LAN and Relay both call
//! [`read_session`], so the answer cannot differ between them (ADR-0023).

use serde::Serialize;

use crate::caller::AuthenticatedClient;
use crate::error::Result;
use crate::pairing::members::{MembershipRole, active_membership};
use crate::state::Home;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResource {
    pub(crate) role: MembershipRole,
    /// What this Controller supports beyond the baseline protocol. An older
    /// Controller sends no list, which clients read as none, so they hide the
    /// surfaces it can't serve.
    pub(crate) features: &'static [&'static str],
}

/// The features this Controller announces.
const FEATURES: &[&str] = &["automations"];

impl SessionResource {
    fn new(role: MembershipRole) -> Self {
        Self {
            role,
            features: FEATURES,
        }
    }
}

/// Reports the calling Access Client's Membership role and the Controller's
/// features.
pub async fn read_session(state: &Home, auth: &AuthenticatedClient) -> Result<SessionResource> {
    let (_, role) = active_membership(&state.db, auth).await?;
    Ok(SessionResource::new(role))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_role_and_features_serialize_in_their_wire_shape() {
        let body = serde_json::to_value(SessionResource::new(MembershipRole::Owner)).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "role": "owner", "features": ["automations"] })
        );
        let member = serde_json::to_value(MembershipRole::Member).unwrap();
        assert_eq!(member, serde_json::json!("member"));
    }
}
