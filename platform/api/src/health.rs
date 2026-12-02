use axum::Json;
use axum::extract::State;
use serde::Serialize;

use nemu_home::health::{check_db, overall_status};
use nemu_home::system::ServiceStatus;

use crate::state::ApiState;

/// The public LAN probe. Discovery reads `status`, so it stays unauthenticated
/// and keeps its fields; the Controller's own health is
/// `nemu_home::system::read_system_status`, a sealed request.
/// The Updater's health gate reads `convex` and `internet`: Core's only
/// internet peer is Convex, so both come from the passive Convex link.
#[derive(Serialize)]
pub(crate) struct HealthResponse {
    pub status: String,
    pub mqtt: bool,
    pub zigbee: bool,
    pub matter: bool,
    pub db: bool,
    pub convex: bool,
    pub internet: bool,
}

pub(crate) async fn health_check(State(state): State<ApiState>) -> Json<HealthResponse> {
    let db_ok = check_db(&state.home).await;
    let mqtt = state.home.health.mqtt();
    let zigbee = state.home.health.zigbee();
    let matter = state.home.health.matter();
    let convex_link = state
        .home
        .system
        .convex_link(state.home.health.relay_link());
    let cloud = convex_link == Some(ServiceStatus::Up);

    Json(HealthResponse {
        status: overall_status(db_ok, mqtt).to_string(),
        mqtt,
        zigbee,
        matter,
        db: db_ok,
        convex: cloud,
        internet: cloud,
    })
}
