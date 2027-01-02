use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use serde_json::{Value, json};
use tokio::sync::watch;

use nemu_home::relay_crypto::envelope::{SealedRequest, SealedResponse};
use nemu_home::relay_crypto::invitation::{SignedInvitationProjection, verify_invitation};
use nemu_home::relay_crypto::projection::{SignedMembershipProjection, verify_projection};
use nemu_home::relay_crypto::wire::b64url_encode;
use nemu_relay::ConvexLink;
use nemu_relay::live::{Listing, Live, LiveConnection, LiveFuture};
use nemu_relay::registration::ControllerSessions;

use super::fixture::{CONTROLLER_ID, Home};

#[derive(Default)]
struct Deployment {
    controller_key: [u8; 32],
    registered: bool,
    calls: Vec<String>,
    memberships: Vec<String>,
    invitations: Vec<String>,
    mailbox: Vec<Value>,
    replies: Vec<Value>,
    claim_windows: Vec<Value>,
    health_alerts: Vec<Value>,
    refusing_health_alerts: bool,
    deregister_failures_left: usize,
    deregister_answers_to_lose: usize,
    live_connections: usize,
    answered_offers: Vec<String>,
    cloud_entitled: bool,
    cloud_full: bool,
    cloud_upload_requests: Vec<Value>,
    cloud_records: Vec<Value>,
    cloud_archive: Vec<u8>,
    retired: bool,
}

#[derive(Clone)]
pub(super) struct FakeConvex {
    site_url: String,
    deployment: Arc<Mutex<Deployment>>,
    offers: Arc<watch::Sender<Vec<Value>>>,
    pending: Arc<watch::Sender<Vec<Value>>>,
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
    if deployment.retired && path != "/controllers/challenge" {
        return refuse(StatusCode::CONFLICT, "retired_epoch");
    }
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
            if deployment.deregister_answers_to_lose > 0 {
                deployment.deregister_answers_to_lose -= 1;
                return refuse(StatusCode::GATEWAY_TIMEOUT, "answer lost");
            }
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
        "/controllers/health-alert" if deployment.refusing_health_alerts => {
            refuse(StatusCode::SERVICE_UNAVAILABLE, "unavailable")
        }
        "/controllers/health-alert" => {
            deployment.health_alerts.push(body);
            Json(json!({ "ok": true })).into_response()
        }
        "/backups/upload-url" if !deployment.cloud_entitled => {
            refuse(StatusCode::FORBIDDEN, "not_entitled")
        }
        "/backups/upload-url" => {
            deployment.cloud_upload_requests.push(body);
            let mut grant = json!({
                "uploadUrl": format!("{}/api/storage/upload?token=t", fake.site_url),
            });
            if deployment.cloud_full {
                grant["remainingBytes"] = json!(4000);
            }
            Json(grant).into_response()
        }
        "/backups/status" => {
            let mut status = json!({
                "optedIn": true, "plan": "supporter", "retention": 7, "backups": 3,
                "lapsedAt": null, "deleteAt": null,
            });
            if deployment.cloud_full {
                status["usedBytes"] = json!(999_996_000);
                status["allowedBytes"] = json!(1_000_000_000);
            }
            Json(status).into_response()
        }
        "/backups/record" if deployment.cloud_full => {
            refuse(StatusCode::PAYLOAD_TOO_LARGE, "storage_limit")
        }
        "/backups/record" => {
            deployment.cloud_records.push(body);
            Json(json!({ "backupId": "backup-1", "deleted": 0 })).into_response()
        }
        "/backups/delete-older-generations" => refuse(StatusCode::CONFLICT, "no_current_backup"),
        _ => refuse(StatusCode::NOT_FOUND, "not_found"),
    }
}

async fn download(
    State(fake): State<FakeConvex>,
    headers: axum::http::HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    fake.deployment.lock().unwrap().calls.push(uri.to_string());
    let session = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    if session != Some("Bearer controller-session") {
        return refuse(StatusCode::FORBIDDEN, "wrong_controller");
    }
    if uri.query() != Some("grant=g") {
        return refuse(StatusCode::NOT_FOUND, "grant_not_found");
    }
    (
        StatusCode::FOUND,
        [(
            axum::http::header::LOCATION,
            format!("{}/storage/archive", fake.site_url),
        )],
    )
        .into_response()
}

async fn stored_archive(State(fake): State<FakeConvex>) -> Response {
    fake.deployment
        .lock()
        .unwrap()
        .cloud_archive
        .clone()
        .into_response()
}

impl FakeConvex {
    pub(super) async fn start(home: &Home) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = Self {
            site_url: format!("http://{}", listener.local_addr().unwrap()),
            deployment: Arc::new(Mutex::new(Deployment {
                controller_key: home.controller_keys().signing_key,
                ..Deployment::default()
            })),
            offers: Arc::new(watch::channel(Vec::new()).0),
            pending: Arc::new(watch::channel(Vec::new()).0),
        };
        let app = Router::new()
            .route("/backups/download", get(download))
            .route("/storage/archive", get(stored_archive))
            .fallback(post(handle))
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    pub(super) fn site_url(&self) -> String {
        self.site_url.clone()
    }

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

    pub(super) fn health_alerts(&self) -> Vec<Value> {
        self.read(|deployment| deployment.health_alerts.clone())
    }

    pub(super) fn refuse_health_alerts(&self, refuse: bool) {
        self.deployment.lock().unwrap().refusing_health_alerts = refuse;
    }

    pub(super) fn holds_membership(&self, membership_id: &str) -> bool {
        self.read(|deployment| deployment.memberships.iter().any(|id| id == membership_id))
    }

    pub(super) fn holds_invitation(&self, invitation_id: &str) -> bool {
        self.read(|deployment| deployment.invitations.iter().any(|id| id == invitation_id))
    }

    pub(super) fn mail(&self, sealed: &SealedRequest) {
        let sealed = serde_json::to_value(sealed).unwrap();
        self.deployment.lock().unwrap().mailbox.push(sealed);
    }

    pub(super) fn mail_live(&self, sealed: &SealedRequest) {
        let sealed = serde_json::to_value(sealed).unwrap();
        self.pending.send_modify(|pending| pending.push(sealed));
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

    pub(super) fn live_link(&self, home: &Home) -> ConvexLink {
        self.link(home).with_live(Arc::new(self.clone()))
    }

    pub(super) fn live_connections(&self) -> usize {
        self.read(|deployment| deployment.live_connections)
    }

    pub(super) fn offer(&self, setup_id: &str) {
        self.offers.send_modify(|offers| {
            offers.push(json!({
                "setupId": setup_id,
                "offer": "browser-offer",
                "accountId": "owner-1",
            }))
        });
    }

    pub(super) fn answered_offers(&self) -> Vec<String> {
        self.read(|deployment| deployment.answered_offers.clone())
    }

    pub(super) fn entitle_cloud_backup(&self, archive: Vec<u8>) {
        let mut deployment = self.deployment.lock().unwrap();
        deployment.cloud_entitled = true;
        deployment.cloud_archive = archive;
    }

    pub(super) fn fill_cloud_storage(&self) {
        self.deployment.lock().unwrap().cloud_full = true;
    }

    pub(super) fn cloud_upload_requests(&self) -> Vec<Value> {
        self.read(|deployment| deployment.cloud_upload_requests.clone())
    }

    pub(super) fn cloud_records(&self) -> Vec<Value> {
        self.read(|deployment| deployment.cloud_records.clone())
    }

    pub(super) fn retire(&self) {
        self.deployment.lock().unwrap().retired = true;
    }

    pub(super) fn reporting_link(&self, home: &Home) -> ConvexLink {
        ConvexLink::loopback(
            &self.site_url,
            home.state.identity.clone(),
            Some(home.state.system.clone()),
        )
    }

    pub(super) fn fail_deregistering(&self, times: usize) {
        self.deployment.lock().unwrap().deregister_failures_left = times;
    }

    pub(super) fn lose_deregister_answers(&self, times: usize) {
        self.deployment.lock().unwrap().deregister_answers_to_lose = times;
    }
}

impl Live for FakeConvex {
    fn connect<'a>(
        &'a self,
        _sessions: &'a Arc<ControllerSessions>,
    ) -> LiveFuture<'a, Arc<dyn LiveConnection>> {
        self.deployment.lock().unwrap().live_connections += 1;
        let connection: Arc<dyn LiveConnection> = Arc::new(self.clone());
        Box::pin(async move { Ok(connection) })
    }
}

impl LiveConnection for FakeConvex {
    fn subscribe<'a>(&'a self, query: &'static str) -> LiveFuture<'a, Listing> {
        let listing = match query {
            "relay:pendingForMe" => listing(&self.pending),
            "setup:offersForMe" => listing(&self.offers),
            _ => return Box::pin(async move { Err(format!("no query {query}")) }),
        };
        Box::pin(async { Ok(listing) })
    }

    fn mutation<'a>(&'a self, name: &'static str, args: Value) -> LiveFuture<'a, ()> {
        let done = match name {
            "relay:respondAsController" => {
                self.deployment
                    .lock()
                    .unwrap()
                    .replies
                    .push(args["sealed"].clone());
                Ok(())
            }
            "setup:answerAsController" => {
                let setup_id = args["setupId"].as_str().unwrap().to_string();
                self.deployment
                    .lock()
                    .unwrap()
                    .answered_offers
                    .push(setup_id);
                Ok(())
            }
            _ => Err(format!("no mutation {name}")),
        };
        Box::pin(async { done })
    }
}

fn listing(rows: &watch::Sender<Vec<Value>>) -> Listing {
    let mut rows = rows.subscribe();
    rows.mark_changed();
    Box::pin(stream::unfold(rows, |mut rows| async move {
        rows.changed().await.ok()?;
        let listed = Value::Array(rows.borrow_and_update().clone());
        Some((Ok(listed), rows))
    }))
}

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

pub(super) fn loopback(site_url: &str, home: &Home) -> ConvexLink {
    ConvexLink::loopback(site_url, home.state.identity.clone(), None)
}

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
