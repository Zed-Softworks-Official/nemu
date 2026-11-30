use axum::Json;
use axum::extract::State;
use serde::Serialize;

use crate::state::ApiState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentifyResponse {
    pub controller_id: String,
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lan_hostname: Option<String>,
    /// Whether a First-Owner claim would be accepted now. Never who claimed
    /// the Home: that is only for the host (ADR-0039).
    pub claimable: bool,
}

pub(crate) async fn identify(State(state): State<ApiState>) -> Json<IdentifyResponse> {
    Json(IdentifyResponse {
        controller_id: state.home.identity.controller_id.clone(),
        name: state.home.identity.name.clone(),
        version: state.version.to_string(),
        lan_hostname: nemu_home::identity::current_lan_hostname(&state.home.db).await,
        claimable: nemu_home::pairing::claim::is_claimable(&state.home.db, chrono::Utc::now())
            .await
            .unwrap_or(false),
    })
}
