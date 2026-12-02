use axum::Json;
use axum::Router;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::json;

use nemu_protocol::relay_error::PROTOCOL_MISMATCH;

use crate::state::ApiState;
use crate::{health, identify};

pub fn router(state: ApiState) -> Router {
    Router::new()
        .route("/api/health", get(health::health_check))
        .route("/api/identify", get(identify::identify))
        .fallback(retired)
        .with_state(state)
}

/// Every other route, which an older client still asks: the Access Client
/// HTTP API, Local sessions, and the LAN WebSocket are gone (ADR-0016).
async fn retired() -> Response {
    (
        StatusCode::UPGRADE_REQUIRED,
        Json(json!({
            "error": {
                "code": PROTOCOL_MISMATCH,
                "message": "Update the Nemu app to reach this Controller.",
            }
        })),
    )
        .into_response()
}
