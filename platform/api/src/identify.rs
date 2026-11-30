use axum::Json;
use axum::extract::State;
use serde::Serialize;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::Error;

/// Until its first registration with Convex the Controller shows neither its
/// ID nor a Claim window (ADR-0041).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentifyResponse {
    pub name: String,
    pub version: String,
    pub registered: bool,
    #[serde(flatten)]
    pub registration: Option<Registered>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Registered {
    pub controller_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lan_hostname: Option<String>,
    /// Whether a First-Owner claim would be accepted now. Never who claimed
    /// the Home: that is only for the host (ADR-0039).
    pub claimable: bool,
}

pub(crate) async fn identify(State(state): State<ApiState>) -> Json<IdentifyResponse> {
    let home = &state.home;
    let registered = nemu_home::identity::is_registered(&home.db, &home.identity.controller_id)
        .await
        .unwrap_or(false);
    let registration = if registered {
        Some(Registered {
            controller_id: home.identity.controller_id.clone(),
            lan_hostname: nemu_home::identity::current_lan_hostname(&home.db).await,
            claimable: nemu_home::pairing::claim::is_claimable(&home.db, chrono::Utc::now())
                .await
                .unwrap_or(false),
        })
    } else {
        None
    };
    Json(IdentifyResponse {
        name: home.identity.name.clone(),
        version: state.version.to_string(),
        registered,
        registration,
    })
}
