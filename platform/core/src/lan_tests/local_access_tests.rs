//! Seam 2 (NEM-63 spec): Core's HTTP router in-process. Recovery Key pairing
//! with CPace, Local sessions, revocation, and the refusal of retired bearer
//! tokens and Pairing codes. The Access Client side runs on Core's own CPace
//! and signing code, which the shared wire vectors tie to the TypeScript
//! client.
//!
//! Most tests need an Access Client but not a particular way of pairing it,
//! so [`pair`] binds one straight to a Membership. Pairing itself is tested
//! here (Recovery Key) and in `local_pairing_tests` (signed runs).
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use diesel::prelude::*;
use ed25519_dalek::SigningKey;
use serde_json::{Value, json};
use tower::ServiceExt;

use nemu_api::ApiState;
use nemu_db::models::Member;
use nemu_db::schema::{access_clients, members, settings};
use nemu_home::pairing::exchange::{
    MAX_RECOVERY_ATTEMPTS, RECOVERY_KEY_SETTING, bind_access_client,
};
use nemu_home::pairing::members::{
    activate_member, count_members, find_member_by_email, find_member_by_user_id, insert_member,
};
use nemu_home::relay_crypto::cpace::{
    CpaceError, Initiator, PairingContext, PartyKeys, ResponderMessage,
};
use nemu_home::relay_crypto::grant::verify_grant;
use nemu_home::relay_crypto::hpke;
use nemu_home::relay_crypto::session::{
    LanRefusal, LocalSessionChallenge, refusal_message, sign_challenge,
};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_encode};
use nemu_home::{DbPool, Home as HomeState};
use nemu_relay::RelayState;

use nemu_home::identity::REGISTERED_CONTROLLER_ID_SETTING;

pub(super) const CONTROLLER_ID: &str = "nemu_00000000feedbeef";

pub(super) async fn empty_home() -> DbPool {
    let pool = nemu_db::test_pool();
    let conn = pool.get().await.unwrap();
    conn.interact(|conn| {
        diesel::delete(access_clients::table).execute(conn)?;
        diesel::delete(members::table).execute(conn)?;
        diesel::delete(nemu_db::schema::claim_window::table).execute(conn)?;
        clear_tombstones(conn)?;
        // Tests that restore a Home raise the epoch; every Home starts at 1.
        diesel::delete(settings::table.find(nemu_relay::handler::IDENTITY_EPOCH_SETTING))
            .execute(conn)?;
        diesel::delete(settings::table.find(RECOVERY_KEY_SETTING)).execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    nemu_home::test_support::clear_health_trend(&pool).await;
    nemu_home::identity::write_setting(&pool, REGISTERED_CONTROLLER_ID_SETTING, CONTROLLER_ID)
        .await
        .unwrap();
    pool
}

/// Tombstones are permanent: the table refuses DELETE. Tests start each
/// Home from nothing with TRUNCATE, which the row trigger does not see.
pub(crate) fn clear_tombstones(conn: &mut PgConnection) -> QueryResult<usize> {
    diesel::sql_query("TRUNCATE access_client_tombstones").execute(conn)
}

pub(crate) fn app_state(pool: DbPool) -> HomeState {
    app_state_on_host(pool, Arc::new(nemu_system::HostReader::rooted_at("/")))
}

fn app_state_on_host(pool: DbPool, host: Arc<dyn nemu_system::Host>) -> HomeState {
    let mut state = nemu_home::test_support::home_on_host(pool, CONTROLLER_ID, host);
    state.account_verifier = Some(Arc::new(super::local_pairing_tests::test_account_verifier()));
    state
}

/// The HTTP router over `state`, as Core serves it.
fn router(state: HomeState) -> Router {
    nemu_api::router(ApiState {
        home: state,
        version: env!("CARGO_PKG_VERSION"),
    })
}

pub(super) struct Home {
    pub(super) state: HomeState,
    app: Router,
}

impl Home {
    pub(super) async fn new() -> Self {
        let state = app_state(empty_home().await);
        let app = router(state.clone());
        Self { state, app }
    }

    /// A Home reading `host` instead of the real one.
    pub(super) async fn on_host(host: Arc<dyn nemu_system::Host>) -> Self {
        let state = app_state_on_host(empty_home().await, host);
        let app = router(state.clone());
        Self { state, app }
    }

    /// The same Home after Core restarts on `host`: the database stays, and
    /// everything Core keeps in memory starts over.
    pub(super) fn restarted_on(&self, host: Arc<dyn nemu_system::Host>) -> Self {
        let mut home = self.moved_to_new_hardware(Arc::clone(&host));
        home.state.system = Arc::new(nemu_home::test_support::system_restarted_on(
            &self.state.system,
            host,
        ));
        home.rebuilt()
    }

    /// The same Home on another Controller: the database comes along, but
    /// nothing kept on the old Controller's disk outside it.
    pub(super) fn moved_to_new_hardware(&self, host: Arc<dyn nemu_system::Host>) -> Self {
        let mut state = app_state_on_host(self.state.db.clone(), host);
        state.identity = Arc::clone(&self.state.identity);
        let app = router(state.clone());
        Self { state, app }
    }

    /// A Home whose Controller has never registered with Convex.
    pub(super) async fn unregistered() -> Self {
        let home = Self::new().await;
        let conn = home.state.db.get().await.unwrap();
        conn.interact(|conn| {
            diesel::delete(settings::table.find(REGISTERED_CONTROLLER_ID_SETTING)).execute(conn)
        })
        .await
        .unwrap()
        .unwrap();
        home
    }

    /// The Relay transport over the same state.
    pub(super) fn relay(&self) -> RelayState {
        RelayState::new(self.state.clone(), None)
    }

    /// The same Home, reading Service logs from `reader`.
    pub(super) fn with_service_log(
        mut self,
        reader: Arc<dyn nemu_home::service_log::ServiceLogReader>,
    ) -> Self {
        self.state.service_log = reader;
        self.rebuilt()
    }

    /// The same Home, serving its (changed) state.
    pub(super) fn rebuilt(self) -> Self {
        let app = router(self.state.clone());
        Self {
            state: self.state,
            app,
        }
    }

    pub(super) async fn call(
        &self,
        method: &str,
        path: &str,
        auth: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path);
        if let Some(auth) = auth {
            request = request.header("authorization", auth);
        }
        let request = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            // Axum's own rejections, such as unknown fields, are plain text.
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, body)
    }

    /// The LAN WebSocket, authorized with `auth`, over an in-memory
    /// connection to this Home's router.
    pub(super) async fn websocket(
        &self,
        auth: &str,
    ) -> tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        let (client, server) = tokio::io::duplex(1 << 16);
        let app = self.app.clone();
        tokio::spawn(async move {
            let service =
                hyper::service::service_fn(move |request: Request<hyper::body::Incoming>| {
                    let mut app = app.clone();
                    async move { tower::Service::call(&mut app, request).await }
                });
            let _ =
                hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new())
                    .serve_connection_with_upgrades(hyper_util::rt::TokioIo::new(server), service)
                    .await;
        });
        let mut request = "ws://controller.local/ws".into_client_request().unwrap();
        request
            .headers_mut()
            .insert("authorization", auth.parse().unwrap());
        tokio_tungstenite::client_async(request, client)
            .await
            .expect("the WebSocket opens")
            .0
    }

    pub(super) async fn member(
        &self,
        user_id: Option<&str>,
        email: &str,
        role: &str,
        status: &str,
    ) -> uuid::Uuid {
        insert_member(&self.state.db, user_id, email, None, role, status, None)
            .await
            .unwrap()
            .id
    }

    fn controller_keys(&self) -> PartyKeys {
        PartyKeys {
            signing_key: self
                .state
                .identity
                .keypair
                .signing_key
                .verifying_key()
                .to_bytes(),
            encryption_key: self.state.identity.encryption_key.public_key,
        }
    }
}

/// An Access Client: its keys, and what pairing gave it.
pub(super) struct Client {
    pub(super) signing: SigningKey,
    pub(super) keys: PartyKeys,
    pub(super) access_client_id: String,
    pub(super) membership_id: String,
    pub(super) grant: String,
    pub(super) pinned: PartyKeys,
}

pub(super) fn new_keys(seed: u8) -> (SigningKey, PartyKeys) {
    let signing = SigningKey::from_bytes(&[seed; 32]);
    let keys = PartyKeys {
        signing_key: signing.verifying_key().to_bytes(),
        encryption_key: hpke::public_key(&[seed.wrapping_add(100); 32]),
    };
    (signing, keys)
}

/// The Account a fixture Access Client pairs for.
pub(super) fn identity_body(user_id: &str, email: &str) -> Value {
    json!({ "clientLabel": "phone", "userId": user_id, "email": email })
}

/// A Recovery Key exchange's fields besides the CPace message: the label and
/// the Account's verified pairing token.
fn recovery_body(user_id: &str, email: &str) -> Value {
    json!({
        "clientLabel": "phone",
        "pairingToken": super::local_pairing_tests::token(user_id, email),
    })
}

/// Why a pairing attempt stopped.
#[derive(Debug, PartialEq)]
enum PairFailure {
    /// The Controller refused a request.
    Refused(StatusCode, String),
    /// The Access Client's own check of the Controller failed.
    Client(CpaceError),
}

async fn try_pair_with(
    home: &Home,
    secret: &str,
    secret_kind: &str,
    seed: u8,
    identity: Value,
) -> Result<Client, PairFailure> {
    let (signing, keys) = new_keys(seed);
    let refused = |(status, body): (StatusCode, Value)| {
        PairFailure::Refused(
            status,
            body["error"]["code"].as_str().unwrap_or("").to_string(),
        )
    };

    let (status, run) = home
        .call(
            "POST",
            "/api/pairing/runs",
            None,
            Some(json!({ "secret": secret_kind })),
        )
        .await;
    if status != StatusCode::CREATED {
        return Err(refused((status, run)));
    }
    assert_eq!(run["controllerId"], CONTROLLER_ID);
    let run_id = run["runId"].as_str().unwrap().to_string();
    let sid = b64url_decode(run["sid"].as_str().unwrap()).unwrap();
    let ctx = PairingContext {
        code: secret,
        controller_id: CONTROLLER_ID,
        sid: &sid,
    };
    let (initiator, message) = Initiator::start(&ctx, &keys);

    let mut body = identity;
    body["ya"] = json!(b64url_encode(&message.ya));
    body["adA"] = json!(b64url_encode(&message.ad_a));
    let (status, reply) = home
        .call(
            "POST",
            &format!("/api/pairing/runs/{run_id}/exchange"),
            None,
            Some(body),
        )
        .await;
    if status != StatusCode::OK {
        return Err(refused((status, reply)));
    }
    let reply = ResponderMessage {
        yb: b64url_decode(reply["yb"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
        ad_b: b64url_decode(reply["adB"].as_str().unwrap()).unwrap(),
        tag_b: b64url_decode(reply["tagB"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
    };
    let outcome = initiator.finish(&reply).map_err(PairFailure::Client)?;

    let (status, paired) = home
        .call(
            "POST",
            &format!("/api/pairing/runs/{run_id}/confirm"),
            None,
            Some(json!({ "tagA": b64url_encode(&outcome.tag_a) })),
        )
        .await;
    if status != StatusCode::OK {
        return Err(refused((status, paired)));
    }
    Ok(Client {
        signing,
        keys,
        access_client_id: paired["accessClientId"].as_str().unwrap().to_string(),
        membership_id: paired["membershipId"].as_str().unwrap().to_string(),
        grant: paired["grant"].as_str().unwrap().to_string(),
        pinned: outcome.controller_keys,
    })
}

/// The Membership a fixture Access Client binds to: the first Owner of an
/// empty Home, the Account's existing Membership, or the pending Invitation
/// for its email. Anything else is `not_a_member`.
async fn fixture_member(home: &Home, user_id: &str, email: &str) -> Result<Member, PairFailure> {
    let db = &home.state.db;
    if count_members(db).await.unwrap() == 0 {
        return Ok(
            insert_member(db, Some(user_id), email, None, "owner", "active", None)
                .await
                .unwrap(),
        );
    }
    if let Some(member) = find_member_by_user_id(db, user_id).await.unwrap() {
        return Ok(member);
    }
    match find_member_by_email(db, &email.to_lowercase())
        .await
        .unwrap()
    {
        Some(member) if member.status == "pending" => {
            Ok(activate_member(db, member.id, user_id, None, None)
                .await
                .unwrap())
        }
        _ => Err(PairFailure::Refused(
            StatusCode::FORBIDDEN,
            "not_a_member".into(),
        )),
    }
}

/// Binds the keys of `seed` to the Account in `identity` without a pairing
/// run, as every pairing path ends.
async fn try_pair(home: &Home, seed: u8, identity: Value) -> Result<Client, PairFailure> {
    let (signing, keys) = new_keys(seed);
    let member = fixture_member(
        home,
        identity["userId"].as_str().unwrap(),
        identity["email"].as_str().unwrap(),
    )
    .await?;
    let paired = bind_access_client(
        &home.state,
        &member,
        identity["clientLabel"].as_str().unwrap(),
        keys.signing_key,
        keys.encryption_key,
        json!("fixture"),
    )
    .await
    .map_err(|error| PairFailure::Refused(nemu_api::status_of(error.kind), error.code))?;
    Ok(Client {
        signing,
        keys,
        access_client_id: paired.access_client_id.to_string(),
        membership_id: paired.membership_id.to_string(),
        grant: paired.grant,
        pinned: home.controller_keys(),
    })
}

pub(super) async fn pair(home: &Home, seed: u8, identity: Value) -> Client {
    try_pair(home, seed, identity).await.unwrap()
}

pub(super) async fn open_session(
    home: &Home,
    client: &Client,
) -> Result<String, (StatusCode, String)> {
    open_session_with_nonce(home, client, &[5u8; 32])
        .await
        .map_err(|(status, body)| (status, body["error"]["code"].as_str().unwrap().to_string()))
}

/// Opens a Local session; on refusal, the status and the error body.
async fn open_session_with_nonce(
    home: &Home,
    client: &Client,
    client_nonce: &[u8; 32],
) -> Result<String, (StatusCode, Value)> {
    let (_, challenge) = home
        .call("POST", "/api/local-sessions/challenge", None, None)
        .await;
    let nonce = b64url_decode(challenge["nonce"].as_str().unwrap()).unwrap();
    let signature = sign_challenge(
        &client.signing,
        &LocalSessionChallenge {
            controller_id: CONTROLLER_ID,
            access_client_id: &client.access_client_id,
            nonce: &nonce,
        },
    );
    let (status, body) = home
        .call(
            "POST",
            "/api/local-sessions",
            None,
            Some(json!({
                "accessClientId": client.access_client_id,
                "nonce": b64url_encode(&nonce),
                "signature": b64url_encode(&signature),
                "clientNonce": b64url_encode(client_nonce),
            })),
        )
        .await;
    if status != StatusCode::CREATED {
        return Err((status, body));
    }
    assert_eq!(body["expiresInSeconds"], 600);
    Ok(format!("NemuSession {}", body["session"].as_str().unwrap()))
}

fn code_of(response: &(StatusCode, Value)) -> (StatusCode, &str) {
    (
        response.0,
        response.1["error"]["code"].as_str().unwrap_or(""),
    )
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_first_owner_gets_a_grant_and_a_local_session() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    // With no body the run is a signed start (ADR-0039) and carries no CPace
    // `sid`. Only the Recovery Key still starts a CPace run.
    let (status, run) = home.call("POST", "/api/pairing/runs", None, None).await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(run.get("sid").is_none());
    assert!(run.get("signature").is_some());
    let (status, run) = home
        .call(
            "POST",
            "/api/pairing/runs",
            None,
            Some(json!({ "secret": "recoveryKey" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        b64url_decode(run["sid"].as_str().unwrap()).unwrap().len(),
        16
    );
    let (status, _) = home
        .call(
            "POST",
            "/api/pairing/runs",
            None,
            Some(json!({ "secret": "pairingCode" })),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let owner = pair(&home, 1, identity_body("owner-1", "owner@example.com")).await;

    // The grant binds the Access Client's own keys.
    let grant = verify_grant(&owner.grant, CONTROLLER_ID, &owner.pinned.signing_key).unwrap();
    assert_eq!(grant.access_client_id, owner.access_client_id);
    assert_eq!(grant.membership_id, owner.membership_id);
    assert_eq!(
        (grant.signing_key, grant.encryption_key),
        (owner.keys.signing_key, owner.keys.encryption_key)
    );

    // Nothing is authorized until a Local session is opened.
    assert_eq!(
        code_of(&home.call("GET", "/api/session", None, None).await),
        (StatusCode::UNAUTHORIZED, "unauthorized")
    );
    let session = open_session(&home, &owner).await.unwrap();
    let (status, body) = home.call("GET", "/api/session", Some(&session), None).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "role": "owner" })));
    let (status, members) = home.call("GET", "/api/members", Some(&session), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(members["members"][0]["role"], "owner");

    // The WebSocket passes the session in its query.
    let token = session.strip_prefix("NemuSession ").unwrap();
    let (status, _) = home
        .call("GET", &format!("/api/session?session={token}"), None, None)
        .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_bearer_pairing_and_pairing_code_routes_are_gone() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let legacy = json!({ "code": "123456", "clientLabel": "old phone", "userId": "owner-1", "email": "owner@example.com" });
    let (status, body) = home.call("POST", "/api/pair", None, Some(legacy)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.get("clientToken").is_none());

    // No Pairing code is minted, before or after the first Access Client.
    let (status, body) = home.call("POST", "/api/pairing-code", None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.get("code").is_none());
    let owner = pair(&home, 9, identity_body("owner-1", "owner@example.com")).await;
    let session = open_session(&home, &owner).await.unwrap();
    let (status, body) = home
        .call("POST", "/api/pairing-code", Some(&session), None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.get("code").is_none());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn unknown_runs_are_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let response = home
        .call(
            "POST",
            &format!("/api/pairing/runs/{}/confirm", uuid::Uuid::new_v4()),
            None,
            Some(json!({ "tagA": "AA" })),
        )
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::NOT_FOUND, "pairing_run_not_found")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_role_is_looked_up_on_every_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let client = pair(&home, 7, identity_body("member-1", "member@example.com")).await;
    let session = open_session(&home, &client).await.unwrap();

    assert_eq!(
        home.call("GET", "/api/session", Some(&session), None)
            .await
            .1,
        json!({ "role": "member" })
    );
    let invite = json!({ "email": "friend@example.com" });
    let response = home
        .call("POST", "/api/members", Some(&session), Some(invite.clone()))
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::FORBIDDEN, "owner_required")
    );

    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        diesel::update(members::table.filter(members::user_id.eq("member-1")))
            .set(members::role.eq("owner"))
            .execute(conn)
    })
    .await
    .unwrap()
    .unwrap();

    // Same session, same grant: the promotion applies at once.
    assert_eq!(
        home.call("GET", "/api/session", Some(&session), None)
            .await
            .1,
        json!({ "role": "owner" })
    );
    let (status, _) = home
        .call("POST", "/api/members", Some(&session), Some(invite))
        .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn local_sessions_refuse_bad_signatures_reused_nonces_and_unknown_clients() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 8, identity_body("owner-1", "owner@example.com")).await;

    let (_, challenge) = home
        .call("POST", "/api/local-sessions/challenge", None, None)
        .await;
    let nonce = b64url_decode(challenge["nonce"].as_str().unwrap()).unwrap();
    let (impostor, _) = new_keys(9);
    let forged = sign_challenge(
        &impostor,
        &LocalSessionChallenge {
            controller_id: CONTROLLER_ID,
            access_client_id: &client.access_client_id,
            nonce: &nonce,
        },
    );
    let attempt = |signature: [u8; 64], id: String| json!({ "accessClientId": id, "nonce": b64url_encode(&nonce), "signature": b64url_encode(&signature), "clientNonce": b64url_encode(&[5u8; 32]) });
    let response = home
        .call(
            "POST",
            "/api/local-sessions",
            None,
            Some(attempt(forged, client.access_client_id.clone())),
        )
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "bad_signature")
    );

    // The nonce was spent by the refused attempt.
    let genuine = sign_challenge(
        &client.signing,
        &LocalSessionChallenge {
            controller_id: CONTROLLER_ID,
            access_client_id: &client.access_client_id,
            nonce: &nonce,
        },
    );
    let response = home
        .call(
            "POST",
            "/api/local-sessions",
            None,
            Some(attempt(genuine, client.access_client_id.clone())),
        )
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "invalid_challenge")
    );

    let stranger = Client {
        access_client_id: uuid::Uuid::new_v4().to_string(),
        ..client
    };
    assert_eq!(
        open_session(&home, &stranger).await,
        Err((StatusCode::UNAUTHORIZED, "unknown_access_client".into()))
    );
    let response = home
        .call(
            "GET",
            "/api/session",
            Some("NemuSession not-a-session"),
            None,
        )
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "local_session_invalid")
    );
}

/// A refusal that makes an Access Client drop its keys must be one nobody on
/// the network can fake: plain HTTP and `nemu.local` give no server
/// authentication. The Controller signs it over the client's own nonce.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn pair_again_refusals_are_signed_over_the_clients_nonce() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 8, identity_body("owner-1", "owner@example.com")).await;
    let pinned = ed25519_dalek::VerifyingKey::from_bytes(&client.pinned.signing_key).unwrap();
    let verifies = |body: &Value, access_client_id: &str, nonce: &[u8; 32]| {
        let Some(signature) = body["error"]["details"]["refusalSignature"].as_str() else {
            return false;
        };
        let signature = b64url_decode(signature).unwrap();
        let message = refusal_message(&LanRefusal {
            controller_id: CONTROLLER_ID,
            access_client_id,
            code: body["error"]["code"].as_str().unwrap(),
            client_nonce: nonce,
        });
        pinned
            .verify_strict(
                &message,
                &ed25519_dalek::Signature::from_slice(&signature).unwrap(),
            )
            .is_ok()
    };
    let refused = |access_client_id: String, signing: SigningKey, nonce: [u8; 32]| {
        let home = &home;
        async move {
            let (_, challenge) = home
                .call("POST", "/api/local-sessions/challenge", None, None)
                .await;
            let challenge = b64url_decode(challenge["nonce"].as_str().unwrap()).unwrap();
            let signature = sign_challenge(
                &signing,
                &LocalSessionChallenge {
                    controller_id: CONTROLLER_ID,
                    access_client_id: &access_client_id,
                    nonce: &challenge,
                },
            );
            let (status, body) = home
                .call(
                    "POST",
                    "/api/local-sessions",
                    None,
                    Some(json!({
                        "accessClientId": access_client_id,
                        "nonce": b64url_encode(&challenge),
                        "signature": b64url_encode(&signature),
                        "clientNonce": b64url_encode(&nonce),
                    })),
                )
                .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
            body
        }
    };

    let stranger = uuid::Uuid::new_v4().to_string();
    let body = refused(stranger.clone(), client.signing.clone(), [1u8; 32]).await;
    assert_eq!(body["error"]["code"], "unknown_access_client");
    assert!(verifies(&body, &stranger, &[1u8; 32]));
    // Bound to this nonce and this Access Client: replayed onto another
    // request it does not verify.
    assert!(!verifies(&body, &stranger, &[2u8; 32]));
    assert!(!verifies(&body, &client.access_client_id, &[1u8; 32]));

    let session = open_session(&home, &client).await.unwrap();
    let (status, _) = home
        .call(
            "DELETE",
            "/api/access-clients/current",
            Some(&session),
            None,
        )
        .await;
    assert!(status.is_success(), "{status}");
    let body = refused(
        client.access_client_id.clone(),
        client.signing.clone(),
        [3u8; 32],
    )
    .await;
    assert_eq!(body["error"]["code"], "tombstoned_access_client");
    assert!(verifies(&body, &client.access_client_id, &[3u8; 32]));

    // A refusal that is no reason to pair again is not signed.
    let (impostor, _) = new_keys(9);
    let other = pair(&home, 10, identity_body("owner-1", "owner@example.com")).await;
    let body = refused(other.access_client_id.clone(), impostor, [4u8; 32]).await;
    assert_eq!(body["error"]["code"], "bad_signature");
    assert!(body["error"]["details"].is_null(), "{body}");

    // Without a usable client nonce there is nothing to sign over.
    let (_, challenge) = home
        .call("POST", "/api/local-sessions/challenge", None, None)
        .await;
    let (status, _) = home
        .call(
            "POST",
            "/api/local-sessions",
            None,
            Some(json!({
                "accessClientId": stranger,
                "nonce": challenge["nonce"],
                "signature": b64url_encode(&[0u8; 64]),
                "clientNonce": b64url_encode(&[0u8; 16]),
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_an_access_client_ends_its_local_sessions_at_once() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 10, identity_body("owner-1", "owner@example.com")).await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 11, identity_body("member-1", "member@example.com")).await;
    let tablet = pair(&home, 12, identity_body("member-1", "member@example.com")).await;
    let owner_session = open_session(&home, &owner).await.unwrap();
    let phone_session = open_session(&home, &phone).await.unwrap();
    let tablet_session = open_session(&home, &tablet).await.unwrap();

    // Owners list Access Clients and revoke one by its Access Client ID.
    let (_, listed) = home
        .call("GET", "/api/access-clients", Some(&owner_session), None)
        .await;
    let ids: Vec<&str> = listed["accessClients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&phone.access_client_id.as_str())
            && ids.contains(&owner.access_client_id.as_str())
    );
    let (status, _) = home
        .call(
            "DELETE",
            &format!("/api/access-clients/{}", tablet.access_client_id),
            Some(&owner_session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let response = home
        .call("GET", "/api/session", Some(&tablet_session), None)
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "local_session_invalid")
    );

    // An Access Client revokes itself.
    let (status, _) = home
        .call(
            "DELETE",
            "/api/access-clients/current",
            Some(&phone_session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let response = home
        .call("GET", "/api/session", Some(&phone_session), None)
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "local_session_invalid")
    );
    // Revoked, not unknown: the tombstone names it (NEM-127).
    assert_eq!(
        open_session(&home, &phone).await,
        Err((StatusCode::UNAUTHORIZED, "tombstoned_access_client".into()))
    );
    assert_eq!(
        home.call("GET", "/api/session", Some(&owner_session), None)
            .await
            .0,
        StatusCode::OK
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn leaving_a_home_ends_every_access_client_of_the_membership() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 13, identity_body("member-1", "member@example.com")).await;
    let tablet = pair(&home, 14, identity_body("member-1", "member@example.com")).await;
    let phone_session = open_session(&home, &phone).await.unwrap();
    let tablet_session = open_session(&home, &tablet).await.unwrap();

    let (status, _) = home
        .call("POST", "/api/members/leave", Some(&phone_session), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for session in [&phone_session, &tablet_session] {
        let response = home.call("GET", "/api/session", Some(session), None).await;
        assert_eq!(
            code_of(&response),
            (StatusCode::UNAUTHORIZED, "local_session_invalid")
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn keys_already_bound_cannot_pair_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    pair(&home, 15, identity_body("owner-1", "owner@example.com")).await;
    assert_eq!(
        try_pair(&home, 15, identity_body("owner-1", "owner@example.com"))
            .await
            .err(),
        Some(PairFailure::Refused(
            StatusCode::CONFLICT,
            "access_client_keys_in_use".into()
        ))
    );
}

/// What an alpha Access Client still holds: a bearer token from `/api/pair`.
const RETIRED_TOKEN: &str = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn bearer_tokens_are_refused_with_a_pair_again_error() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 17, identity_body("owner-1", "owner@example.com")).await;
    let bearer = format!("Bearer {RETIRED_TOKEN}");

    for path in ["/api/session", "/api/devices", "/api/access-clients"] {
        let response = home.call("GET", path, Some(&bearer), None).await;
        assert_eq!(
            code_of(&response),
            (StatusCode::UNAUTHORIZED, "bearer_token_retired"),
            "{path}"
        );
        let response = home
            .call("GET", &format!("{path}?token={RETIRED_TOKEN}"), None, None)
            .await;
        assert_eq!(
            code_of(&response),
            (StatusCode::UNAUTHORIZED, "bearer_token_retired"),
            "{path}?token="
        );
    }
    // The WebSocket refuses it too.
    let response = home
        .call("GET", &format!("/ws?token={RETIRED_TOKEN}"), None, None)
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "bearer_token_retired")
    );

    // A bearer token next to a valid Local session still fails: the
    // Controller never falls back to a token, and never mixes the two.
    let session = open_session(&home, &owner).await.unwrap();
    let token = session.strip_prefix("NemuSession ").unwrap();
    assert_eq!(
        home.call("GET", &format!("/api/session?session={token}"), None, None)
            .await
            .0,
        StatusCode::OK
    );
    let response = home
        .call(
            "GET",
            &format!("/api/session?session={token}"),
            Some(&bearer),
            None,
        )
        .await;
    assert_eq!(
        code_of(&response),
        (StatusCode::UNAUTHORIZED, "bearer_token_retired")
    );

    // The token routes are gone; Access Clients are listed by their IDs.
    for path in ["/api/tokens", "/api/tokens/current"] {
        let method = if path.ends_with("current") {
            "DELETE"
        } else {
            "GET"
        };
        assert_eq!(
            home.call(method, path, Some(&session), None).await.0,
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let (status, listed) = home
        .call("GET", "/api/access-clients", Some(&session), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let listed = listed["accessClients"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], json!(owner.access_client_id));
    assert_eq!(listed[0]["label"], json!("phone"));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn first_owner_bootstrap_is_only_pairing() {
    // `/api/members/bootstrap` linked a bearer token to a new Owner; CPace
    // pairing now bootstraps the first Owner itself.
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 18, identity_body("owner-1", "owner@example.com")).await;
    let session = open_session(&home, &owner).await.unwrap();
    let (status, _) = home
        .call(
            "POST",
            "/api/members/bootstrap",
            Some(&session),
            Some(json!({ "userId": "owner-2", "email": "other@example.com" })),
        )
        .await;
    // `/api/members/{id}` only deletes, so the path no longer runs anything.
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    let (_, members) = home.call("GET", "/api/members", Some(&session), None).await;
    assert_eq!(members["members"].as_array().unwrap().len(), 1);
}

/// Privacy check (NEM-131): Convex stores a sealed request and its sealed
/// response exactly as the Access Client and Controller wrote them. No part
/// of either works as a LAN credential, and the request cannot be run again.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn nothing_in_a_relay_envelope_authenticates_as_an_access_client() {
    use nemu_home::relay_crypto::envelope::{RequestHeader, open_response, seal_request};

    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 19, identity_body("owner-1", "owner@example.com")).await;
    let header = RequestHeader {
        controller_id: CONTROLLER_ID.to_string(),
        identity_epoch: 1,
        access_client_id: phone.access_client_id.clone(),
        request_id: "privacy-check".to_string(),
        counter: 1,
        expires_at: u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap() + 20_000,
    };
    let (sealed, keys) = seal_request(
        header.clone(),
        br#"{"type":"getSession"}"#,
        &phone.pinned.encryption_key,
        &phone.signing,
    )
    .unwrap();
    let response = nemu_relay::handler::handle_sealed_request(
        &home.relay(),
        nemu_relay::handler::RequestPath::Relay,
        &sealed,
    )
    .await
    .unwrap();
    let reply: Value = serde_json::from_slice(
        &open_response(&response, &sealed, &keys, &phone.pinned.signing_key).unwrap(),
    )
    .unwrap();
    assert_eq!(reply, json!({ "type": "session", "role": "owner" }));

    // Every value Convex holds for this exchange: the clear headers and the
    // opaque sealed parts.
    let mut stored = Vec::new();
    collect_strings(&serde_json::to_value(&sealed).unwrap(), &mut stored);
    collect_strings(&serde_json::to_value(&response).unwrap(), &mut stored);
    assert!(stored.len() >= 8, "{stored:?}");
    for value in &stored {
        let encoded = urlencode(value);
        for (auth, query) in [
            (Some(format!("NemuSession {value}")), String::new()),
            (Some(format!("Bearer {value}")), String::new()),
            (None, format!("?session={encoded}")),
            (None, format!("?token={encoded}")),
        ] {
            let (status, _) = home
                .call(
                    "GET",
                    &format!("/api/session{query}"),
                    auth.as_deref(),
                    None,
                )
                .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{auth:?}{query}");
        }
    }

    // The request's signature does not open a Local session either: it
    // signs the envelope, not a Controller nonce.
    let (_, challenge) = home
        .call("POST", "/api/local-sessions/challenge", None, None)
        .await;
    let (status, _) = home
        .call(
            "POST",
            "/api/local-sessions",
            None,
            Some(json!({
                "accessClientId": phone.access_client_id,
                "nonce": challenge["nonce"],
                "signature": sealed.signature,
                "clientNonce": b64url_encode(&[5u8; 32]),
            })),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Replaying the stored request is refused before it runs again.
    let replayed = nemu_relay::handler::handle_sealed_request(
        &home.relay(),
        nemu_relay::handler::RequestPath::Relay,
        &sealed,
    )
    .await
    .unwrap();
    let refusal: Value = serde_json::from_slice(
        &open_response(&replayed, &sealed, &keys, &phone.pinned.signing_key).unwrap(),
    )
    .unwrap();
    assert_eq!(refusal["ok"], json!(false), "{refusal}");
}

fn collect_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Number(number) => out.push(number.to_string()),
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, out)),
        Value::Object(fields) => fields.values().for_each(|item| collect_strings(item, out)),
        _ => {}
    }
}

fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_recovery_key_authorizes_only_a_new_owner_access_client() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let recovery_key = "ABCD-EFGH-JKLM-NPQR";
    let recover =
        |seed: u8, body: Value| try_pair_with(&home, recovery_key, "recoveryKey", seed, body);

    assert_eq!(
        recover(18, recovery_body("owner-1", "owner@example.com"))
            .await
            .err(),
        Some(PairFailure::Refused(
            StatusCode::CONFLICT,
            "recovery_unavailable".into()
        ))
    );
    nemu_home::identity::write_setting(&home.state.db, RECOVERY_KEY_SETTING, recovery_key)
        .await
        .unwrap();

    // The Account is the verified token's, never one the client names. A
    // missing, empty, forged or expired token is refused, and takes no
    // Recovery Key guess, however often it is tried.
    let unproven = Some(PairFailure::Refused(
        StatusCode::UNAUTHORIZED,
        "invalid_account_proof".into(),
    ));
    let owner_token = super::local_pairing_tests::token("owner-1", "owner@example.com");
    let forged = format!("{}x", &owner_token[..owner_token.len() - 1]);
    for _ in 0..=MAX_RECOVERY_ATTEMPTS {
        for token in ["", "not-a-jwt", forged.as_str()] {
            let body = json!({ "clientLabel": "phone", "pairingToken": token });
            assert_eq!(recover(19, body).await.err(), unproven);
        }
    }
    let expired = super::local_pairing_tests::expired_token("owner-1", "owner@example.com");
    let body = json!({ "clientLabel": "phone", "pairingToken": expired });
    assert_eq!(recover(19, body).await.err(), unproven);
    assert!(matches!(
        recover(19, json!({ "clientLabel": "phone" })).await.err(),
        Some(PairFailure::Refused(StatusCode::UNPROCESSABLE_ENTITY, _))
    ));
    let claimed = json!({
        "clientLabel": "phone",
        "pairingToken": super::local_pairing_tests::token("member-1", "member@example.com"),
        "userId": "owner-1",
        "email": "owner@example.com",
    });
    assert!(matches!(
        recover(19, claimed).await.err(),
        Some(PairFailure::Refused(StatusCode::UNPROCESSABLE_ENTITY, _))
    ));

    // A verified Account that is not an active Owner is refused.
    for (user_id, email) in [
        ("member-1", "member@example.com"),
        ("stranger", "stranger@example.com"),
    ] {
        assert_eq!(
            recover(19, recovery_body(user_id, email)).await.err(),
            Some(PairFailure::Refused(
                StatusCode::FORBIDDEN,
                "owner_required".into()
            ))
        );
    }

    let owner = recover(20, recovery_body("owner-1", "owner@example.com"))
        .await
        .unwrap();
    // The client pinned the real Controller keys from the CPace exchange.
    assert_eq!(owner.pinned, home.controller_keys());
    let session = open_session(&home, &owner).await.unwrap();
    assert_eq!(
        home.call("GET", "/api/session", Some(&session), None)
            .await
            .1,
        json!({ "role": "owner" })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_wrong_recovery_key_fails_on_the_client_and_runs_out_of_guesses() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let recovery_key = "ABCD-EFGH-JKLM-NPQR";
    nemu_home::identity::write_setting(&home.state.db, RECOVERY_KEY_SETTING, recovery_key)
        .await
        .unwrap();

    for _ in 0..MAX_RECOVERY_ATTEMPTS {
        assert_eq!(
            try_pair_with(
                &home,
                "WXYZ-WXYZ-WXYZ-WXYZ",
                "recoveryKey",
                3,
                recovery_body("owner-1", "owner@example.com")
            )
            .await
            .err(),
            Some(PairFailure::Client(CpaceError::ConfirmationFailed))
        );
    }
    // Every run took a guess, so even the right key is now refused.
    assert_eq!(
        try_pair_with(
            &home,
            recovery_key,
            "recoveryKey",
            3,
            recovery_body("owner-1", "owner@example.com")
        )
        .await
        .err(),
        Some(PairFailure::Refused(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_attempts".into()
        ))
    );
}

// Access Client tombstones (NEM-127).

use nemu_db::schema::access_client_tombstones;
use nemu_home::pairing::tombstones::{
    ArchivedAccessClientTombstone, access_client_status, restore_tombstones_on,
};
use nemu_home::relay_crypto::envelope::AccessClientStatus;

async fn status_of(home: &Home, access_client_id: &str) -> AccessClientStatus {
    access_client_status(&home.state.db, access_client_id)
        .await
        .unwrap()
}

/// Pairing again with the keys of `seed` is refused, and fresh keys
/// (`fresh_seed`) still pair.
async fn assert_keys_refused(home: &Home, seed: u8, fresh_seed: u8, identity: Value) {
    assert_eq!(
        try_pair(home, seed, identity.clone()).await.err(),
        Some(PairFailure::Refused(
            StatusCode::FORBIDDEN,
            "tombstoned_access_client".into()
        ))
    );
    pair(home, fresh_seed, identity).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_an_access_client_tombstones_its_id_and_keys() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 40, identity_body("owner-1", "owner@example.com")).await;
    let phone = pair(&home, 41, identity_body("owner-1", "owner@example.com")).await;
    let owner_session = open_session(&home, &owner).await.unwrap();
    assert!(matches!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Active { signing_key } if signing_key == phone.keys.signing_key
    ));

    let (status, _) = home
        .call(
            "DELETE",
            &format!("/api/access-clients/{}", phone.access_client_id),
            Some(&owner_session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // The ID is refused over LAN and by the Relay check.
    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
    assert_eq!(
        open_session(&home, &phone).await.err(),
        Some((StatusCode::UNAUTHORIZED, "tombstoned_access_client".into()))
    );
    // Its keys never get a new grant, under any new ID.
    assert_keys_refused(&home, 41, 42, identity_body("owner-1", "owner@example.com")).await;
    // Others are unaffected; unknown IDs stay unknown.
    assert!(matches!(
        status_of(&home, &owner.access_client_id).await,
        AccessClientStatus::Active { .. }
    ));
    assert_eq!(
        status_of(&home, &uuid::Uuid::new_v4().to_string()).await,
        AccessClientStatus::Unknown
    );
    assert_eq!(
        status_of(&home, "not-a-uuid").await,
        AccessClientStatus::Unknown
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_the_current_access_client_tombstones_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 43, identity_body("owner-1", "owner@example.com")).await;
    let session = open_session(&home, &phone).await.unwrap();
    let (status, _) = home
        .call(
            "DELETE",
            "/api/access-clients/current",
            Some(&session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
    // The Home has no Access Client left, so the first-Owner path is open
    // again, but not to the revoked keys.
    assert_keys_refused(&home, 43, 44, identity_body("owner-1", "owner@example.com")).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_over_relay_drops_local_sessions_and_closes_websockets_at_once() {
    use futures_util::StreamExt;
    use nemu_home::caller::AuthenticatedClient;
    use tokio_tungstenite::tungstenite::Message;

    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 45, identity_body("owner-1", "owner@example.com")).await;
    let session = open_session(&home, &phone).await.unwrap();
    let token = session.strip_prefix("NemuSession ").unwrap().to_string();
    let id = uuid::Uuid::parse_str(&phone.access_client_id).unwrap();
    let mut socket = home.websocket(&session).await;

    // The Relay handler calls the same function as the LAN route.
    nemu_home::access::revoke_current(
        &home.state,
        &AuthenticatedClient {
            access_client_id: id,
            label: "phone".into(),
            user_id: Some("owner-1".into()),
        },
    )
    .await
    .unwrap();
    assert_eq!(home.state.local_sessions.resolve(&token), None);
    // Open WebSockets of the client close.
    let closed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Close(_)) | Err(_) => return,
                Ok(_) => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "the revoked client's WebSocket closes");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn leaving_a_home_tombstones_every_access_client_of_the_membership() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 46, identity_body("member-1", "member@example.com")).await;
    let tablet = pair(&home, 47, identity_body("member-1", "member@example.com")).await;
    let session = open_session(&home, &phone).await.unwrap();
    let tablet_token = open_session(&home, &tablet).await.unwrap();

    let (status, _) = home
        .call("POST", "/api/members/leave", Some(&session), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for client in [&phone, &tablet] {
        assert_eq!(
            status_of(&home, &client.access_client_id).await,
            AccessClientStatus::Tombstoned
        );
    }
    let token = tablet_token.strip_prefix("NemuSession ").unwrap();
    assert_eq!(home.state.local_sessions.resolve(token), None);

    // Invited back, the Account pairs only with new keys.
    home.member(None, "member@example.com", "member", "pending")
        .await;
    assert_keys_refused(
        &home,
        47,
        48,
        identity_body("member-1", "member@example.com"),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn removing_a_member_tombstones_its_access_clients() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 49, identity_body("owner-1", "owner@example.com")).await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 50, identity_body("member-1", "member@example.com")).await;
    let phone_session = open_session(&home, &phone).await.unwrap();
    let owner_session = open_session(&home, &owner).await.unwrap();

    let (status, _) = home
        .call(
            "DELETE",
            &format!("/api/members/{member}"),
            Some(&owner_session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
    let token = phone_session.strip_prefix("NemuSession ").unwrap();
    assert_eq!(home.state.local_sessions.resolve(token), None);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn tombstones_are_never_deleted_or_changed() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 51, identity_body("owner-1", "owner@example.com")).await;
    let session = open_session(&home, &phone).await.unwrap();
    home.call(
        "DELETE",
        "/api/access-clients/current",
        Some(&session),
        None,
    )
    .await;

    let conn = home.state.db.get().await.unwrap();
    let (deleted, updated, count) = conn
        .interact(|conn| {
            let deleted = diesel::delete(access_client_tombstones::table).execute(conn);
            let updated = diesel::update(access_client_tombstones::table)
                .set(access_client_tombstones::revoked_at.eq(chrono::Utc::now()))
                .execute(conn);
            let count = access_client_tombstones::table
                .count()
                .get_result::<i64>(conn)
                .unwrap();
            (deleted.is_err(), updated.is_err(), count)
        })
        .await
        .unwrap();
    assert!(deleted && updated);
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restoring_tombstones_never_brings_a_revoked_access_client_back() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 52, identity_body("owner-1", "owner@example.com")).await;
    // The backup's Home had revoked these keys; this Home still holds them.
    let restored = ArchivedAccessClientTombstone {
        access_client_id: uuid::Uuid::new_v4(),
        signing_key: phone.keys.signing_key.to_vec(),
        encryption_key: phone.keys.encryption_key.to_vec(),
        revoked_at: chrono::Utc::now(),
    };
    let conn = home.state.db.get().await.unwrap();
    let archived = restored.clone();
    conn.interact(move |conn| {
        conn.transaction(|conn| {
            restore_tombstones_on(conn, std::slice::from_ref(&archived))?;
            // Restoring the same backup twice changes nothing.
            restore_tombstones_on(conn, std::slice::from_ref(&archived))
        })
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        status_of(&home, &restored.access_client_id.to_string()).await,
        AccessClientStatus::Tombstoned
    );
    assert_ne!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Active {
            signing_key: phone.keys.signing_key
        }
    );
    assert_eq!(
        open_session(&home, &phone)
            .await
            .err()
            .map(|(status, _)| status),
        Some(StatusCode::UNAUTHORIZED)
    );
    assert_keys_refused(&home, 52, 53, identity_body("owner-1", "owner@example.com")).await;
}
