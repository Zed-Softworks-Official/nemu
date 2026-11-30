use axum::Json;
use axum::extract::State;
use serde::Serialize;

use nemu_home::caller::AuthenticatedClient;
use nemu_home::health::{HealthSummary, check_db, overall_status, read_health_summary};

use crate::error::ApiResult;
use crate::state::ApiState;

/// The public LAN probe. Discovery reads `status`, so it stays unauthenticated
/// and unchanged; the role-aware summary is [`read_health_summary`].
#[derive(Serialize)]
pub(crate) struct HealthResponse {
    pub status: String,
    pub mqtt: bool,
    pub zigbee: bool,
    pub matter: bool,
    pub db: bool,
}

pub(crate) async fn health_check(State(state): State<ApiState>) -> Json<HealthResponse> {
    let db_ok = check_db(&state).await;
    let mqtt = state.health.mqtt();
    let zigbee = state.health.zigbee();
    let matter = state.health.matter();

    Json(HealthResponse {
        status: overall_status(db_ok, mqtt).to_string(),
        mqtt,
        zigbee,
        matter,
        db: db_ok,
    })
}

pub(crate) async fn health_summary(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<HealthSummary>> {
    Ok(Json(read_health_summary(&state, &auth).await?))
}
