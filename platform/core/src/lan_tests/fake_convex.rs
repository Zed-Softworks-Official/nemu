//! A Convex deployment, faked over plain HTTP on this machine: the
//! Controller endpoints Core's cloud link calls, with each projection's
//! signature checked against the Controller's key, as `controllers.ts`,
//! `membership.ts` and `invitations.ts` do. It has no Relay subscription, so
//! Core's Relay loop reads its mailbox over HTTP. Production Convex and the
//! Canary Convex are two instances (ADR-0045).

use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{Value, json};

use nemu_home::relay_crypto::envelope::{SealedRequest, SealedResponse};
use nemu_home::relay_crypto::invitation::{SignedInvitationProjection, verify_invitation};
use nemu_home::relay_crypto::projection::{SignedMembershipProjection, verify_projection};
use nemu_home::relay_crypto::wire::b64url_encode;
use nemu_relay::ConvexLink;

use super::fixture::{CONTROLLER_ID, Home};

#[derive(Default)]
struct Deployment {
    controller_key: [u8; 32],
    registered: bool,
    /// Every call Core made, by path.
    calls: Vec<String>,
    /// Membership IDs of the routing projections it holds.
    memberships: Vec<String>,
    /// Invitation IDs of the Invitation projections it holds.
    invitations: Vec<String>,
    mailbox: Vec<Value>,
    replies: Vec<Value>,
    /// Every Claim window report, in order.
    claim_windows: Vec<Value>,
    deregister_failures_left: usize,
}

#[derive(Clone)]
pub(super) struct FakeConvex {
    site_url: String,
    deployment: Arc<Mutex<Deployment>>,
}

fn session() -> Response {
    Json(json!({
        "token": "controller-session",
        "expiresAt": chrono::Utc::now().timestamp_millis() + 60 * 60 * 1000,
    }))
    .into_response()
}

fn refuse(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}

async fn handle(
    State(fake): State<FakeConvex>,
    uri: axum::http::Uri,
    Json(body): Json<Value>,
) -> Response {
    let path = uri.path().to_string();
    let mut deployment = fake.deployment.lock().unwrap();
    deployment.calls.push(path.clone());
    match path.as_str() {
        "/controllers/challenge" => {
            Json(json!({ "nonce": b64url_encode(&[7; 32]) })).into_response()
        }
        "/controllers/register" => {
            deployment.registered = true;
            session()
        }
        "/controllers/session" if deployment.registered => session(),
        "/controllers/session" => refuse(StatusCode::UNAUTHORIZED, "unknown_controller"),
        "/controllers/deregister" => {
            if deployment.deregister_failures_left > 0 {
                deployment.deregister_failures_left -= 1;
                return refuse(StatusCode::INTERNAL_SERVER_ERROR, "Failed to deregister");
            }
            deployment.registered = false;
            deployment.memberships.clear();
            deployment.invitations.clear();
            deployment.mailbox.clear();
            Json(json!({ "ok": true })).into_response()
        }
        "/membership/publish" => {
            let signed: SignedMembershipProjection =
                serde_json::from_value(body["signed"].clone()).unwrap();
            let projection =
                verify_projection(&signed, CONTROLLER_ID, &deployment.controller_key).unwrap();
            deployment.memberships.push(projection.membership_id);
            Json(json!({ "outcome": "stored" })).into_response()
        }
        "/invitations/publish" => {
            let signed: SignedInvitationProjection =
                serde_json::from_value(body["signed"].clone()).unwrap();
            let invitation =
                verify_invitation(&signed, CONTROLLER_ID, &deployment.controller_key).unwrap();
            deployment.invitations.push(invitation.invitation_id);
            Json(json!({ "outcome": "stored" })).into_response()
        }
        "/relay/pending" => {
            let messages = std::mem::take(&mut deployment.mailbox);
            Json(json!({ "messages": messages })).into_response()
        }
        "/relay/respond" => {
            deployment.replies.push(body["sealed"].clone());
            Json(json!({ "ok": true })).into_response()
        }
        "/controllers/claim-window" => {
            deployment.claim_windows.push(body);
            Json(json!({ "ok": true })).into_response()
        }
        _ => refuse(StatusCode::NOT_FOUND, "not_found"),
    }
}

impl FakeConvex {
    /// A deployment that checks projections against `home`'s Controller key.
    pub(super) async fn start(home: &Home) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = Self {
            site_url: format!("http://{}", listener.local_addr().unwrap()),
            deployment: Arc::new(Mutex::new(Deployment {
                controller_key: home.controller_keys().signing_key,
                ..Deployment::default()
            })),
        };
        let app = Router::new()
            .fallback(post(handle))
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    pub(super) fn site_url(&self) -> String {
        self.site_url.clone()
    }

    /// Core's link to this deployment, as Core would build it for this site URL.
    pub(super) fn link(&self, home: &Home) -> ConvexLink {
        loopback(&self.site_url, home)
    }

    fn read<T>(&self, read: impl FnOnce(&Deployment) -> T) -> T {
        read(&self.deployment.lock().unwrap())
    }

    pub(super) fn registered(&self) -> bool {
        self.read(|deployment| deployment.registered)
    }

    pub(super) fn calls(&self, path: &str) -> usize {
        self.read(|deployment| deployment.calls.iter().filter(|call| *call == path).count())
    }

    pub(super) fn all_calls(&self) -> usize {
        self.read(|deployment| deployment.calls.len())
    }

    pub(super) fn holds_membership(&self, membership_id: &str) -> bool {
        self.read(|deployment| deployment.memberships.iter().any(|id| id == membership_id))
    }

    pub(super) fn holds_invitation(&self, invitation_id: &str) -> bool {
        self.read(|deployment| deployment.invitations.iter().any(|id| id == invitation_id))
    }

    /// Puts a sealed request in this deployment's Relay mailbox.
    pub(super) fn mail(&self, sealed: &SealedRequest) {
        let sealed = serde_json::to_value(sealed).unwrap();
        self.deployment.lock().unwrap().mailbox.push(sealed);
    }

    pub(super) fn replies(&self) -> Vec<SealedResponse> {
        self.read(|deployment| {
            deployment
                .replies
                .iter()
                .map(|reply| serde_json::from_value(reply.clone()).unwrap())
                .collect()
        })
    }

    pub(super) fn claim_windows(&self) -> Vec<Value> {
        self.read(|deployment| deployment.claim_windows.clone())
    }

    /// Answers the next `times` deregistrations with a 500.
    pub(super) fn fail_deregistering(&self, times: usize) {
        self.deployment.lock().unwrap().deregister_failures_left = times;
    }
}

/// A Convex that takes connections and never answers.
pub(super) async fn hanging() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site_url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            held.push(socket);
        }
    });
    site_url
}

/// Core's link to a fake Convex at `site_url`.
pub(super) fn loopback(site_url: &str, home: &Home) -> ConvexLink {
    ConvexLink::loopback(site_url, home.state.identity.clone(), None)
}

/// Waits until `done` holds, polling, and fails the test after a while.
pub(super) async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    while !done() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting: {what}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}
