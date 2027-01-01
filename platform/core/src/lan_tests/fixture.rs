use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use chrono::Utc;
use diesel::prelude::*;
use ed25519_dalek::SigningKey;
use serde_json::{Value, json};
use tower::ServiceExt;

use nemu_api::ApiState;
use nemu_db::models::Member;
use nemu_db::schema::{access_clients, members, relay_replay_windows, settings};
use nemu_home::backup_key::RECOVERY_WRAP_PUBLIC_KEY_SETTING;
use nemu_home::identity::REGISTERED_CONTROLLER_ID_SETTING;
use nemu_home::pairing::exchange::bind_access_client;
use nemu_home::pairing::members::{
    activate_member, count_members, find_member_by_email, find_member_by_user_id, insert_member,
};
use nemu_home::pairing::recovery_key::OWNER_RECOVERY_SECRET_SETTING;
use nemu_home::relay_crypto::cpace::PartyKeys;
use nemu_home::relay_crypto::envelope::{
    RequestHeader, RequestKeys, SealedRequest, SealedResponse, open_response, seal_request,
};
use nemu_home::relay_crypto::hpke;
use nemu_home::{DbPool, Home as HomeState};
use nemu_relay::RelayState;
use nemu_relay::handler::{RequestPath, handle_handshake, handle_sealed_request};

pub(super) const CONTROLLER_ID: &str = "nemu_00000000feedbeef";

pub(super) async fn empty_home() -> DbPool {
    let pool = nemu_db::test_pool();
    let conn = pool.get().await.unwrap();
    conn.interact(|conn| {
        diesel::delete(access_clients::table).execute(conn)?;
        diesel::delete(members::table).execute(conn)?;
        diesel::delete(nemu_db::schema::claim_window::table).execute(conn)?;
        clear_tombstones(conn)?;
        diesel::delete(settings::table.find(nemu_relay::handler::IDENTITY_EPOCH_SETTING))
            .execute(conn)?;
        diesel::delete(settings::table.find(nemu_relay::registration::RETIRED_INSTANCE_SETTING))
            .execute(conn)?;
        diesel::delete(settings::table.find(OWNER_RECOVERY_SECRET_SETTING)).execute(conn)?;
        diesel::delete(settings::table.find(RECOVERY_WRAP_PUBLIC_KEY_SETTING)).execute(conn)?;
        diesel::delete(nemu_db::schema::local_backups::table).execute(conn)?;
        diesel::delete(nemu_db::schema::cloud_backup_schedule::table).execute(conn)?;
        diesel::delete(nemu_db::schema::backup_keys::table).execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    nemu_home::test_support::clear_health_trend(&pool).await;
    nemu_home::test_support::clear_home_timezone_and_location(&pool).await;
    nemu_home::test_support::clear_update_window(&pool).await;
    nemu_home::test_support::clear_automations(&pool).await;
    nemu_home::identity::write_setting(&pool, REGISTERED_CONTROLLER_ID_SETTING, CONTROLLER_ID)
        .await
        .unwrap();
    pool
}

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

fn router(state: HomeState) -> Router {
    nemu_api::router(ApiState {
        home: state,
        version: env!("CARGO_PKG_VERSION"),
    })
}

pub(super) struct Home {
    pub(super) state: HomeState,
    app: Router,
    uncached: bool,
}

impl Home {
    pub(super) async fn new() -> Self {
        Self::serving(app_state(empty_home().await))
    }

    fn serving(state: HomeState) -> Self {
        let app = router(state.clone());
        Self {
            state,
            app,
            uncached: false,
        }
    }

    pub(super) async fn uncached_on_host(host: Arc<dyn nemu_system::Host>) -> Self {
        let mut state = app_state_on_host(empty_home().await, host);
        state.cache = nemu_home::test_support::down_cache();
        Self {
            uncached: true,
            ..Self::serving(state)
        }
    }

    pub(super) fn restarted_on(&self, host: Arc<dyn nemu_system::Host>) -> Self {
        let mut home = self.moved_to_new_hardware(Arc::clone(&host));
        home.state.system = Arc::new(nemu_home::test_support::system_restarted_on(
            &self.state.system,
            host,
        ));
        home.rebuilt()
    }

    pub(super) fn moved_to_new_hardware(&self, host: Arc<dyn nemu_system::Host>) -> Self {
        let mut state = app_state_on_host(self.state.db.clone(), host);
        state.identity = Arc::clone(&self.state.identity);
        if self.uncached {
            state.cache = nemu_home::test_support::down_cache();
        }
        Self {
            uncached: self.uncached,
            ..Self::serving(state)
        }
    }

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

    pub(super) fn relay(&self) -> RelayState {
        RelayState::new(self.state.clone(), None)
    }

    pub(super) fn link(&self) -> RequestPath {
        RequestPath::LocalLink(self.relay().open_links.open().0)
    }

    pub(super) fn with_service_log(
        mut self,
        reader: Arc<dyn nemu_home::service_log::ServiceLogReader>,
    ) -> Self {
        self.state.service_log = reader;
        self.rebuilt()
    }

    pub(super) fn rebuilt(self) -> Self {
        Self {
            uncached: self.uncached,
            ..Self::serving(self.state)
        }
    }

    pub(super) async fn handshake(&self, message: Value) -> Value {
        self.handshake_on(self.link(), message).await
    }

    pub(super) async fn handshake_on(&self, path: RequestPath, message: Value) -> Value {
        handle_handshake(&self.relay(), path, message.to_string().as_bytes()).await
    }

    pub(super) async fn audit_records(&self) -> Vec<Value> {
        nemu_home::audit::list_recent(&self.state.db, 200)
            .await
            .unwrap()
            .into_iter()
            .map(|row| {
                json!({
                    "kind": row.kind,
                    "actorUserId": row.actor_user_id,
                    "summary": row.summary,
                    "detail": row.detail,
                })
            })
            .collect()
    }

    pub(super) async fn ask(&self, client: &Client, action: Value) -> Value {
        self.ask_on(self.link(), client, action).await
    }

    pub(super) async fn ask_over_relay(&self, client: &Client, action: Value) -> Value {
        self.ask_on(RequestPath::RELAY, client, action).await
    }

    pub(super) async fn ask_on(&self, path: RequestPath, client: &Client, action: Value) -> Value {
        let request_id = uuid::Uuid::new_v4().to_string();
        self.ask_as(path, client, &request_id, action).await
    }

    pub(super) async fn ask_as(
        &self,
        path: RequestPath,
        client: &Client,
        request_id: &str,
        action: Value,
    ) -> Value {
        let epoch = self.identity_epoch().await;
        let (sealed, keys) = self.seal_as(client, request_id, epoch, action).await;
        let reply = handle_sealed_request(&self.relay(), path, &sealed)
            .await
            .expect("Core answers");
        open(client, &sealed, &keys, &reply)
    }

    pub(super) async fn seal(
        &self,
        client: &Client,
        action: Value,
    ) -> (SealedRequest, RequestKeys) {
        let request_id = uuid::Uuid::new_v4().to_string();
        let epoch = self.identity_epoch().await;
        self.seal_as(client, &request_id, epoch, action).await
    }

    pub(super) async fn identity_epoch(&self) -> u64 {
        nemu_home::identity::current_identity_epoch(&self.state.db)
            .await
            .unwrap()
    }

    pub(super) async fn ask_at_epoch(
        &self,
        identity_epoch: u64,
        client: &Client,
        action: Value,
    ) -> Value {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (sealed, keys) = self
            .seal_as(client, &request_id, identity_epoch, action)
            .await;
        let reply = handle_sealed_request(&self.relay(), self.link(), &sealed)
            .await
            .expect("Core answers");
        open(client, &sealed, &keys, &reply)
    }

    async fn seal_as(
        &self,
        client: &Client,
        request_id: &str,
        identity_epoch: u64,
        action: Value,
    ) -> (SealedRequest, RequestKeys) {
        let counter = self.next_counter(client).await;
        let header = RequestHeader {
            controller_id: CONTROLLER_ID.into(),
            identity_epoch,
            access_client_id: client.access_client_id.clone(),
            request_id: request_id.to_owned(),
            counter,
            expires_at: u64::try_from(Utc::now().timestamp_millis()).unwrap() + 20_000,
        };
        let action = action.to_string();
        seal_request(
            header,
            action.as_bytes(),
            &client.pinned.encryption_key,
            &client.signing,
        )
        .unwrap()
    }

    async fn next_counter(&self, client: &Client) -> u64 {
        let Ok(id) = uuid::Uuid::parse_str(&client.access_client_id) else {
            return 1;
        };
        let conn = self.state.db.get().await.unwrap();
        let highest: Option<i64> = conn
            .interact(move |conn| {
                relay_replay_windows::table
                    .find(id)
                    .select(relay_replay_windows::highest)
                    .first(conn)
                    .optional()
            })
            .await
            .unwrap()
            .unwrap();
        u64::try_from(highest.unwrap_or(0)).unwrap() + 1
    }

    pub(super) async fn call(&self, method: &str, path: &str) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .body(Body::empty())
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, body)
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

    pub(super) fn controller_keys(&self) -> PartyKeys {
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

pub(super) fn open(
    client: &Client,
    sealed: &SealedRequest,
    keys: &RequestKeys,
    reply: &SealedResponse,
) -> Value {
    let plaintext = open_response(reply, sealed, keys, &client.pinned.signing_key).unwrap();
    serde_json::from_slice(&plaintext).unwrap()
}

pub(super) fn code(reply: &Value) -> &str {
    reply["error"]["code"].as_str().unwrap_or("")
}

pub(super) fn body_of(mut reply: Value, kind: &str) -> Value {
    assert_eq!(reply["type"], kind, "{reply}");
    reply.as_object_mut().unwrap().remove("type");
    reply
}

pub(super) fn done(reply: &Value) -> bool {
    *reply == json!({ "type": "commandResult", "ok": true })
}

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

pub(super) fn identity_body(user_id: &str, email: &str) -> Value {
    json!({ "clientLabel": "phone", "userId": user_id, "email": email })
}

async fn fixture_member(home: &Home, user_id: &str, email: &str) -> Result<Member, String> {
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
        _ => Err("not_a_member".into()),
    }
}

pub(super) async fn try_pair(home: &Home, seed: u8, identity: Value) -> Result<Client, String> {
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
    .map_err(|error| error.code)?;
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
