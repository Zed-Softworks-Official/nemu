//! The caller's Membership role for the current session.
//!
//! Clients use the role only to decide what to show. Every operation still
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
}

/// Reports the calling Access Client's Membership role.
pub async fn read_session(state: &Home, auth: &AuthenticatedClient) -> Result<SessionResource> {
    let (_, role) = active_membership(&state.db, auth).await?;
    Ok(SessionResource { role })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_role_serializes_in_its_wire_shape() {
        let body = serde_json::to_value(SessionResource {
            role: MembershipRole::Owner,
        })
        .unwrap();
        assert_eq!(body, serde_json::json!({ "role": "owner" }));
        let member = serde_json::to_value(MembershipRole::Member).unwrap();
        assert_eq!(member, serde_json::json!("member"));
    }
}
