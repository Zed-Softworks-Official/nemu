//! A Convex deployment, faked over plain HTTP on this machine: the
//! Controller endpoints Core's cloud link calls, with each projection's
//! signature checked against the Controller's key, as `controllers.ts`,
//! `membership.ts` and `invitations.ts` do. Core's link to it has no live
//! functions unless a test asks for them ([`FakeConvex::live`]), so Core's
//! Relay loop reads its mailbox over HTTP. Production Convex and the Canary
//! Convex are two instances (ADR-0045).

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
    /// Deregistrations that delete everything but whose answer is lost.
    deregister_answers_to_lose: usize,
    live_connections: usize,
    /// Setup IDs of the Local link offers Core answered here.
    answered_offers: Vec<String>,
    /// Whether an Owner's Plan entitles the Home to Cloud backup (NEM-462).
    cloud_entitled: bool,
    /// The bodies of `/backups/record`.
    cloud_records: Vec<Value>,
    /// The archive a download grant leads to.
    cloud_archive: Vec<u8>,
    /// A restore retired this Controller instance (NEM-147): every call
    /// with its session, and every session or registration, is refused.
    retired: bool,
}

#[derive(Clone)]
pub(super) struct FakeConvex {
    site_url: String,
    deployment: Arc<Mutex<Deployment>>,
    /// The Local link offers `setup:offersForMe` lists.
    offers: Arc<watch::Sender<Vec<Value>>>,
    /// The sealed requests `relay:pendingForMe` lists.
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
        "/backups/upload-url" if !deployment.cloud_entitled => {
            refuse(StatusCode::FORBIDDEN, "not_entitled")
        }
        "/backups/upload-url" => Json(json!({
            "uploadUrl": format!("{}/api/storage/upload?token=t", fake.site_url),
        }))
        .into_response(),
        "/backups/record" => {
            deployment.cloud_records.push(body);
            Json(json!({ "backupId": "backup-1", "deleted": 0 })).into_response()
        }
        "/backups/delete-older-generations" => refuse(StatusCode::CONFLICT, "no_current_backup"),
        _ => refuse(StatusCode::NOT_FOUND, "not_found"),
    }
}

/// Redeems a download grant made for this Controller: only with its
/// Controller session, then on to storage, as Convex does.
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
    /// A deployment that checks projections against `home`'s Controller key.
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

    /// Lists a sealed request on `relay:pendingForMe` only, so only a live
    /// subscription reads it.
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

    /// Core's link to this deployment, with its live functions served too.
    pub(super) fn live_link(&self, home: &Home) -> ConvexLink {
        self.link(home).with_live(Arc::new(self.clone()))
    }

    pub(super) fn live_connections(&self) -> usize {
        self.read(|deployment| deployment.live_connections)
    }

    /// Lists a browser's Local link offer on `setup:offersForMe`.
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

    /// Lets the Home store Cloud backups, which lead downloads to `archive`.
    pub(super) fn entitle_cloud_backup(&self, archive: Vec<u8>) {
        let mut deployment = self.deployment.lock().unwrap();
        deployment.cloud_entitled = true;
        deployment.cloud_archive = archive;
    }

    pub(super) fn cloud_records(&self) -> Vec<Value> {
        self.read(|deployment| deployment.cloud_records.clone())
    }

    /// Refuses this Controller from now on as an instance a restore retired.
    pub(super) fn retire(&self) {
        self.deployment.lock().unwrap().retired = true;
    }

    /// Core's link to this deployment, its calls feeding Core's System
    /// status, as the production link's do.
    pub(super) fn reporting_link(&self, home: &Home) -> ConvexLink {
        ConvexLink::loopback(
            &self.site_url,
            home.state.identity.clone(),
            Some(home.state.system.clone()),
        )
    }

    /// Answers the next `times` deregistrations with a 500.
    pub(super) fn fail_deregistering(&self, times: usize) {
        self.deployment.lock().unwrap().deregister_failures_left = times;
    }

    /// Deletes everything on the next `times` deregistrations, but answers
    /// each with an error, as when the answer is lost on the way back.
    pub(super) fn lose_deregister_answers(&self, times: usize) {
        self.deployment.lock().unwrap().deregister_answers_to_lose = times;
    }
}

/// The live functions: Local link offers, and the Relay requests of
/// [`FakeConvex::mail_live`]. [`FakeConvex::mail`] stays HTTP-only.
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

/// The rows `rows` holds, listed now and again on every change.
fn listing(rows: &watch::Sender<Vec<Value>>) -> Listing {
    let mut rows = rows.subscribe();
    rows.mark_changed();
    Box::pin(stream::unfold(rows, |mut rows| async move {
        rows.changed().await.ok()?;
        let listed = Value::Array(rows.borrow_and_update().clone());
        Some((Ok(listed), rows))
    }))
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
