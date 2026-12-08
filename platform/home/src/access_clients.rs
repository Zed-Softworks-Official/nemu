use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::audit::{AuditKind, AuditWrite};
use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::require_owner;
use crate::pairing::access_clients::{delete_access_client, list_access_clients};
use crate::state::Home;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessClientResource {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) created_at: String,
    pub(crate) last_seen_at: Option<String>,
    pub(crate) user_id: Option<String>,
}

pub async fn list_household_access_clients(state: &Home) -> Result<Vec<AccessClientResource>> {
    state
        .cache
        .get_or_load(&CacheKey::access_clients(), || load_access_clients(state))
        .await
}

async fn load_access_clients(state: &Home) -> Result<Vec<AccessClientResource>> {
    let access_clients = list_access_clients(&state.db)
        .await
        .map_err(Error::internal)?;
    let mut resources: Vec<_> = access_clients
        .into_iter()
        .map(|(client, member)| {
            (
                client.created_at,
                AccessClientResource {
                    id: client.id.to_string(),
                    label: client.label,
                    created_at: client.created_at.to_rfc3339(),
                    last_seen_at: client.last_seen_at.map(|ts| ts.to_rfc3339()),
                    user_id: member.user_id,
                },
            )
        })
        .collect();
    resources.sort_by_key(|(created_at, _)| std::cmp::Reverse(*created_at));
    Ok(resources
        .into_iter()
        .map(|(_, resource)| resource)
        .collect())
}

pub async fn revoke_household_access_client(
    state: &Home,
    auth: &AuthenticatedClient,
    access_client_id: &str,
) -> Result<()> {
    let not_found = || Error::not_found("not_found", "Access Client not found");
    let id = Uuid::parse_str(access_client_id)
        .map_err(|_| Error::bad_request("invalid_id", "The Access Client ID must be a UUID"))?;

    let target = load_access_clients(state)
        .await?
        .into_iter()
        .find(|client| client.id == id.to_string())
        .ok_or_else(not_found)?;

    let is_self = auth.access_client_id == id
        || (auth.member.user_id.is_some() && auth.member.user_id == target.user_id);
    if !is_self {
        require_owner(auth)?;
    }

    let audit = Some(revocation_audit(auth, id, &target.label));
    let deleted = delete_access_client(&state.db, &state.identity.controller_id, id, audit)
        .await
        .map_err(Error::internal)?;
    crate::members::memberships_changed(state).await;
    state.drop_access_client(id);
    crate::backup_key::announce(state)
        .await
        .map_err(Error::internal)?;

    if deleted { Ok(()) } else { Err(not_found()) }
}

pub(crate) fn revocation_audit(
    auth: &AuthenticatedClient,
    access_client_id: Uuid,
    label: &str,
) -> AuditWrite {
    AuditWrite {
        kind: AuditKind::AccessClientRevoked,
        actor_user_id: auth.user_id(),
        summary: format!("revoked access client {label}"),
        detail: serde_json::json!({
            "action": "revoke",
            "accessClientId": access_client_id,
            "label": label,
        }),
    }
}
