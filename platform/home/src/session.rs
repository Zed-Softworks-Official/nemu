use serde::Serialize;

use crate::caller::AuthenticatedClient;
use crate::error::Result;
use crate::pairing::members::{MembershipRole, active_membership};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResource {
    pub(crate) role: MembershipRole,
    pub(crate) features: &'static [&'static str],
}

const FEATURES: &[&str] = &["automations"];

impl SessionResource {
    fn new(role: MembershipRole) -> Self {
        Self {
            role,
            features: FEATURES,
        }
    }
}

pub fn read_session(auth: &AuthenticatedClient) -> Result<SessionResource> {
    let (_, role) = active_membership(auth)?;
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
