use axum::Json;
use axum::extract::{Path, Query, State};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use nemu_home::caller::AuthenticatedClient;
use nemu_home::health::{check_db, overall_status};
use nemu_home::health_trend::{HealthTrend, read_health_trend};
use nemu_home::service_log::{ServiceLogRequest, ServiceLogSnapshot, read_service_log};
use nemu_home::system::{Service, ServiceStatus, SystemStatus, read_system_status};

use crate::error::ApiResult;
use crate::state::ApiState;

/// The public LAN probe. Discovery reads `status`, so it stays unauthenticated
/// and keeps its fields; the Controller's own health is [`read_system_status`].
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

pub(crate) async fn system_status(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<SystemStatus>> {
    Ok(Json(read_system_status(&state.home, &auth).await?))
}

#[derive(Debug, Deserialize)]
pub(crate) struct HealthTrendQuery {
    since: Option<DateTime<Utc>>,
}

pub(crate) async fn health_trend(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Query(query): Query<HealthTrendQuery>,
) -> ApiResult<Json<HealthTrend>> {
    Ok(Json(
        read_health_trend(&state.home, &auth, query.since).await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ServiceLogQuery {
    since: Option<DateTime<Utc>>,
}

pub(crate) async fn service_log_snapshot(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(service): Path<Service>,
    Query(query): Query<ServiceLogQuery>,
) -> ApiResult<Json<ServiceLogSnapshot>> {
    let request = ServiceLogRequest {
        service,
        since: query.since,
    };
    Ok(Json(read_service_log(&state.home, &auth, request).await?))
}
