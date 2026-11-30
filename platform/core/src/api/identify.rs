use axum::Json;
use axum::extract::State;
use serde::Serialize;

use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentifyResponse {
    pub controller_id: String,
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lan_hostname: Option<String>,
    /// Whether a First-Owner claim would be accepted now. Never who claimed
    /// the Home: that is only for the host (ADR-0039).
    pub claimable: bool,
}

pub async fn identify(State(state): State<AppState>) -> Json<IdentifyResponse> {
    Json(IdentifyResponse {
        controller_id: state.identity.controller_id.clone(),
        name: state.identity.name.clone(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        lan_hostname: crate::tls::current_lan_hostname(&state.db).await,
        claimable: crate::pairing::claim::is_claimable(&state.db, chrono::Utc::now())
            .await
            .unwrap_or(false),
    })
}
