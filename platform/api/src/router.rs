use axum::Router;
use axum::http::{HeaderValue, Method};
use axum::middleware;
use axum::routing::{delete, get, patch, post, put};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::middleware::require_local_session;
use crate::state::ApiState;
use crate::{
    approvals, audit, devices, health, history_budget, history_health, identify, landing,
    local_access, matter, members, pairing, rooms, session, updates, ws, zigbee,
};

/// Allow browser webviews (Next.js dev/prod) to call the LAN controller API.
fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(
            |origin: &HeaderValue, _request_parts| {
                let Ok(origin) = origin.to_str() else {
                    return false;
                };
                origin.starts_with("http://localhost:")
                    || origin.starts_with("http://127.0.0.1:")
                    || origin.starts_with("http://nemu.local:")
                    || origin.starts_with("https://localhost:")
                    || origin.starts_with("https://127.0.0.1:")
                    || origin.starts_with("https://nemu.local:")
                    || origin == "https://app.nemu.sh"
                    || origin == "https://dashboard.nemu.sh"
                    || origin == "https://nemu.sh"
            },
        ))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            axum::http::header::ACCEPT,
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
        ])
        .allow_credentials(true)
}

pub fn router(state: ApiState) -> Router {
    let public = Router::new()
        .route("/", get(landing::landing))
        .route("/api/health", get(health::health_check))
        .route("/api/identify", get(identify::identify))
        .route("/api/pairing/runs", post(local_access::start))
        .route(
            "/api/pairing/runs/{run_id}/exchange",
            post(local_access::exchange_keys),
        )
        .route(
            "/api/pairing/runs/{run_id}/confirm",
            post(local_access::confirm),
        )
        .route("/api/pairing/runs/{run_id}/pair", post(local_access::pair))
        .route(
            "/api/pairing/approvals/{approval_id}",
            get(approvals::approval_status),
        )
        .route(
            "/api/local-sessions/challenge",
            post(local_access::challenge),
        )
        .route("/api/local-sessions", post(local_access::open));

    let protected = Router::new()
        .route("/api/session", get(session::show))
        .route("/api/devices", get(devices::list_devices))
        .route(
            "/api/devices/{id}",
            get(devices::get_device)
                .patch(devices::patch_device)
                .delete(devices::delete_device),
        )
        .route("/api/devices/{id}/set", post(devices::set_device))
        .route(
            "/api/devices/{id}/components/{component_id}/room",
            put(devices::put_component_room),
        )
        .route(
            "/api/devices/{id}/outlets/{outlet_id}",
            patch(devices::patch_outlet),
        )
        .route(
            "/api/rooms",
            get(rooms::list_rooms).post(rooms::create_room),
        )
        .route(
            "/api/rooms/{id}",
            patch(rooms::patch_room).delete(rooms::delete_room),
        )
        .route("/api/zigbee/permit-join", post(zigbee::permit_join))
        .route("/api/matter/commission", post(matter::commission))
        .route("/api/matter/cancel", post(matter::cancel))
        .route(
            "/api/matter/wifi",
            get(matter::get_wifi).put(matter::put_wifi),
        )
        .route(
            "/api/access-clients",
            get(pairing::list_access_clients_handler),
        )
        .route(
            "/api/access-clients/current",
            delete(pairing::revoke_current_handler),
        )
        .route(
            "/api/access-clients/{id}",
            delete(pairing::revoke_access_client_handler),
        )
        .route(
            "/api/members",
            get(members::list_members_handler).post(members::invite_member_handler),
        )
        .route("/api/members/leave", post(members::leave_home_handler))
        .route("/api/members/{id}", delete(members::delete_member_handler))
        .route("/api/audit", get(audit::list_audit))
        .route("/api/access-client-approvals", get(approvals::list_handler))
        .route(
            "/api/access-client-approvals/{approval_id}",
            post(approvals::decide_handler),
        )
        .route(
            "/api/history/budget",
            get(history_budget::show).put(history_budget::update),
        )
        .route("/api/history/health", get(history_health::history_health))
        .route("/api/system/status", get(health::system_status))
        .route("/api/system/trend", get(health::health_trend))
        .route(
            "/api/system/logs/{service}",
            get(health::service_log_snapshot),
        )
        .route("/api/updates", get(updates::status))
        .route("/api/updates/apply", post(updates::apply))
        .route("/api/updates/rollback", post(updates::rollback))
        .route("/api/updates/channel", post(updates::switch_channel))
        .route("/ws", get(ws::ws_handler))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_local_session,
        ));

    public
        .merge(protected)
        .layer(cors_layer())
        .with_state(state)
}
