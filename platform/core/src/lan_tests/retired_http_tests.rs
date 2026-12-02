//! ADR-0016 for the routes NEM-337 retired: an older client that still asks
//! Core's HTTP API or LAN WebSocket is told its protocol is gone, never a
//! bare 404 it could mistake for a missing Device or a down Controller.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use axum::http::StatusCode;

use super::fixture::{Home, code};

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_older_client_is_told_to_update_whatever_it_asks() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    for (method, path) in [
        ("POST", "/api/local-sessions/challenge"),
        ("POST", "/api/local-sessions"),
        ("POST", "/api/pairing/runs"),
        ("GET", "/api/session"),
        ("GET", "/api/devices"),
        ("DELETE", "/api/access-clients/current"),
        ("GET", "/api/audit"),
        ("GET", "/api/history/budget"),
        ("GET", "/api/system/status"),
        ("GET", "/ws"),
    ] {
        let (status, body) = home.call(method, path).await;

        assert_eq!(
            status,
            StatusCode::UPGRADE_REQUIRED,
            "{method} {path}: {body}"
        );
        assert_eq!(code(&body), "protocol_mismatch", "{method} {path}: {body}");
        let message = body["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains("Update"), "{method} {path}: {body}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn health_and_identify_are_still_served() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    let (health, _) = home.call("GET", "/api/health").await;
    let (identify, _) = home.call("GET", "/api/identify").await;

    assert_eq!(health, StatusCode::OK);
    assert_eq!(identify, StatusCode::OK);
}
