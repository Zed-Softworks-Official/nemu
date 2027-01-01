use axum::Json;
use axum::extract::State;
use serde::Serialize;

use nemu_home::health::{check_db, overall_status};
use nemu_home::system::ServiceStatus;

use crate::state::ApiState;

#[derive(Serialize)]
pub(crate) struct HealthResponse {
    pub status: String,
    pub mqtt: bool,
    pub zigbee: bool,
    pub matter: bool,
    pub db: bool,
    pub convex: bool,
    pub internet: bool,
    pub commissioning: bool,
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
        commissioning: state.home.health.adding.any(),
    })
}
