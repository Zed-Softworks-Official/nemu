use std::sync::Arc;

use ed25519_dalek::SigningKey;
use serde_json::{Value, json};
use uuid::Uuid;

use super::*;
use crate::state::RelayState;
use nemu_home::DbPool;
use nemu_home::crypto::{ControllerEncryptionKey, ControllerKeypair};
use nemu_home::identity::ControllerIdentity;
use nemu_home::pairing::access_clients::{AccessClientInput, insert_access_client};
use nemu_home::pairing::members::{find_member_by_user_id, insert_member};
use nemu_home::relay_crypto::envelope::{open_response, seal_request};
use nemu_home::relay_crypto::hpke;
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_encode};
use nemu_home::test_support;

mod automations_cache;
mod history;
mod history_cache;
mod live_readings_cache;
mod membership_cache;
mod rooms_cache;
mod service_log;

const CONTROLLER_ID: &str = "nemu_00000000cafef00d";

async fn empty_home() -> DbPool {
    let pool = test_support::test_pool();
    test_support::clear_memberships(&pool).await;
    test_support::clear_rooms(&pool).await;
    test_support::clear_health_trend(&pool).await;
    test_support::clear_automations(&pool).await;
    test_support::clear_cloud_backup_schedule(&pool).await;
    pool
}

fn app_state(pool: DbPool, identity: Arc<ControllerIdentity>) -> RelayState {
    let mut home = test_support::home(pool, CONTROLLER_ID);
    home.identity = identity;
    RelayState::new(home, None)
}

fn controller_identity() -> Arc<ControllerIdentity> {
    Arc::new(ControllerIdentity {
        controller_id: CONTROLLER_ID.to_string(),
        name: "Test Home".to_string(),
        keypair: ControllerKeypair::generate(),
        encryption_key: ControllerEncryptionKey::generate(),
        identity_epoch: nemu_home::identity::INITIAL_IDENTITY_EPOCH,
    })
}

struct Mailbox {
    state: RelayState,
}

impl Mailbox {
    async fn deliver(&self, path: RequestPath, sealed: &SealedRequest) -> Option<SealedResponse> {
        handle_sealed_request(&self.state, path, sealed).await
    }
}

struct Client {
    id: String,
    signing: SigningKey,
    controller_signing_key: [u8; 32],
    controller_encryption_key: [u8; 32],
    counter: u64,
    epoch: u64,
}

struct Sent {
    sealed: SealedRequest,
    keys: RequestKeys,
}

impl Client {
    fn header(&mut self, request_id: &str) -> RequestHeader {
        self.counter += 1;
        RequestHeader {
            controller_id: CONTROLLER_ID.into(),
            identity_epoch: self.epoch,
            access_client_id: self.id.clone(),
            request_id: request_id.into(),
            counter: self.counter,
            expires_at: now_ms() + 20_000,
        }
    }

    fn seal_with(&self, header: RequestHeader, action: &Value, signing: &SigningKey) -> Sent {
        let (sealed, keys) = seal_request(
            header,
            action.to_string().as_bytes(),
            &self.controller_encryption_key,
            signing,
        )
        .unwrap();
        Sent { sealed, keys }
    }

    fn seal(&mut self, request_id: &str, action: Value) -> Sent {
        let header = self.header(request_id);
        self.seal_with(header, &action, &self.signing.clone())
    }

    fn open(&self, sent: &Sent, reply: Option<SealedResponse>) -> Value {
        let reply = reply.expect("Core answers this request");
        let plaintext = open_response(
            &reply,
            &sent.sealed,
            &sent.keys,
            &self.controller_signing_key,
        )
        .expect("the reply opens with the pinned Controller key");
        serde_json::from_slice(&plaintext).unwrap()
    }
}

fn now_ms() -> u64 {
    u64::try_from(Utc::now().timestamp_millis()).unwrap()
}

struct Home {
    mailbox: Mailbox,
}

impl Home {
    async fn new() -> Self {
        let state = app_state(empty_home().await, controller_identity());
        Self {
            mailbox: Mailbox { state },
        }
    }

    async fn with_commands(commands: Arc<dyn nemu_home::CommandPublisher>) -> Self {
        Self::configured(|home| home.commands = commands).await
    }

    async fn configured(configure: impl FnOnce(&mut nemu_home::Home)) -> Self {
        let mut home = test_support::home(empty_home().await, CONTROLLER_ID);
        home.identity = controller_identity();
        configure(&mut home);
        Self {
            mailbox: Mailbox {
                state: RelayState::new(home, None),
            },
        }
    }

    fn state(&self) -> &RelayState {
        &self.mailbox.state
    }

    fn local_link(&self) -> RequestPath {
        RequestPath::LocalLink(self.state().open_links.open().0)
    }

    fn restart(&self) -> Self {
        let state = self.state();
        Self {
            mailbox: Mailbox {
                state: app_state(state.home.db.clone(), state.home.identity.clone()),
            },
        }
    }

    async fn client(&self, user_id: &str, role: &str, seed: u8) -> Client {
        let member = insert_member(
            &self.state().home.db,
            Some(user_id),
            &format!("{user_id}@example.com"),
            None,
            role,
            "active",
            None,
        )
        .await
        .unwrap();
        let signing = SigningKey::from_bytes(&[seed; 32]);
        let id = Uuid::new_v4();
        insert_access_client(
            &self.state().home.db,
            AccessClientInput {
                id,
                member_id: member.id,
                label: "phone".into(),
                signing_key: signing.verifying_key().to_bytes(),
                encryption_key: hpke::public_key(&[seed.wrapping_add(100); 32]),
            },
            None,
        )
        .await
        .unwrap();
        let identity = &self.state().home.identity;
        Client {
            id: id.to_string(),
            signing,
            controller_signing_key: identity.keypair.signing_key.verifying_key().to_bytes(),
            controller_encryption_key: identity.encryption_key.public_key,
            counter: 0,
            epoch: INITIAL_IDENTITY_EPOCH,
        }
    }

    async fn exchange(&self, client: &Client, sent: &Sent) -> Value {
        self.exchange_on(RequestPath::RELAY, client, sent).await
    }

    async fn exchange_on(&self, path: RequestPath, client: &Client, sent: &Sent) -> Value {
        client.open(sent, self.mailbox.deliver(path, &sent.sealed).await)
    }

    async fn count_rooms(&self, name: &str) -> usize {
        nemu_home::setup::load_rooms(&self.state().home)
            .await
            .unwrap()
            .iter()
            .filter(|room| room.name == name)
            .count()
    }
}

fn error_code(reply: &Value) -> &str {
    reply["error"]["code"].as_str().unwrap_or("")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_sealed_request_is_answered_as_its_access_client() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;

    let sent = client.seal("r1", json!({ "type": "getSession" }));
    let on_the_wire = serde_json::to_string(&sent.sealed).unwrap();
    assert!(!on_the_wire.contains("getSession"), "{on_the_wire}");

    let reply = home.exchange(&client, &sent).await;
    assert_eq!(
        reply,
        json!({ "type": "session", "role": "owner", "features": ["automations"] })
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn requests_sent_together_on_one_local_link_are_each_answered_once() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let path = home.local_link();
    let sent: Vec<Sent> = (1..=8)
        .map(|n| client.seal(&format!("r{n}"), json!({ "type": "getSession" })))
        .collect();

    let replies = futures_util::future::join_all(
        sent.iter()
            .map(|sent| home.mailbox.deliver(path, &sent.sealed)),
    )
    .await;

    for (sent, reply) in sent.iter().zip(replies) {
        assert_eq!(
            client.open(sent, reply),
            json!({ "type": "session", "role": "owner", "features": ["automations"] })
        );
    }
    let replayed = home.exchange_on(path, &client, &sent[3]).await;
    assert_eq!(error_code(&replayed), "replayed", "{replayed}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_replayed_request_claims_no_local_link() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let sent = client.seal("r1", json!({ "type": "getSession" }));
    let links: Vec<_> = (0..8).map(|_| home.state().open_links.open()).collect();

    futures_util::future::join_all(links.iter().map(|(link, _)| {
        home.mailbox
            .deliver(RequestPath::LocalLink(*link), &sent.sealed)
    }))
    .await;

    let claimed = links
        .iter()
        .filter(|(link, _)| home.state().open_links.is_claimed(*link))
        .count();
    assert_eq!(claimed, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_read_the_same_system_status() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;

    let sent = owner.seal("r1", json!({ "type": "getSystemStatus" }));
    let for_owner = home.exchange(&owner, &sent).await;
    let sent = member.seal("r1", json!({ "type": "getSystemStatus" }));
    let for_member = home.exchange(&member, &sent).await;

    assert_eq!(for_owner["type"], "systemStatus", "{for_owner}");
    assert_eq!(for_owner["identity"]["controllerId"], CONTROLLER_ID);
    assert_eq!(for_owner["services"][0]["service"], "core");
    assert_eq!(for_owner["services"], for_member["services"]);
    assert_eq!(
        for_owner["identity"]["controllerId"],
        for_member["identity"]["controllerId"]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_reads_the_health_trend_over_the_relay() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut member = home.client("user_member", "member", 2).await;
    nemu_home::system::tick(&home.state().home).await;

    let sent = member.seal("r1", json!({ "type": "getHealthTrend" }));
    let reply = home.exchange(&member, &sent).await;
    let sent = member.seal(
        "r2",
        json!({ "type": "getHealthTrend", "since": reply["samples"][0]["at"] }),
    );
    let newer = home.exchange(&member, &sent).await;

    assert_eq!(reply["type"], "healthTrend", "{reply}");
    assert_eq!(reply["samples"].as_array().unwrap().len(), 1, "{reply}");
    assert_eq!(reply["events"][0]["service"], "core");
    assert_eq!(newer["samples"], json!([]), "{newer}");
    assert_eq!(newer["events"], json!([]), "{newer}");
}

const MAX_OPAQUE_CHARS: usize = 256 * 1024;

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_full_day_of_health_trend_arrives_in_replies_convex_accepts() {
    use chrono::{Duration, DurationRound, Utc};

    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut member = home.client("user_member", "member", 2).await;
    let start = (Utc::now() - Duration::hours(24))
        .duration_trunc(Duration::minutes(1))
        .unwrap();
    let day: Vec<_> = (0..24 * 60)
        .map(|minute| start + Duration::minutes(minute))
        .collect();
    test_support::seed_health_trend(&home.state().home.db, day.clone(), day.clone()).await;

    let (mut samples, mut events) = (Vec::new(), Vec::new());
    let mut since = Value::Null;
    for page in 0.. {
        assert!(page < 10, "the trend never finished paging");
        let sent = member.seal(
            &format!("r{page}"),
            json!({ "type": "getHealthTrend", "since": since }),
        );
        let sealed = home.mailbox.deliver(RequestPath::RELAY, &sent.sealed).await;
        let ciphertext = serde_json::to_value(&sealed).unwrap()["ciphertext"]
            .as_str()
            .unwrap()
            .len();
        assert!(
            ciphertext <= MAX_OPAQUE_CHARS,
            "page {page}: {ciphertext} chars"
        );
        let reply = member.open(&sent, sealed);
        assert_eq!(reply["type"], "healthTrend", "{reply}");
        samples.extend(
            reply["samples"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["at"].clone()),
        );
        events.extend(
            reply["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["at"].clone()),
        );
        if reply["more"] != json!(true) {
            break;
        }
        since = samples.last().unwrap().clone();
    }

    let expected: Vec<Value> = day.iter().map(|at| json!(at)).collect();
    assert_eq!(samples, expected);
    assert_eq!(events, expected);
}

async fn last_seen(home: &Home, client: &mut Client) -> Value {
    let sent = client.seal(
        &Uuid::new_v4().to_string(),
        json!({ "type": "listAccessClients" }),
    );
    let reply = home.exchange(client, &sent).await;
    let clients = reply["accessClients"].as_array().expect("{reply}").clone();
    clients
        .into_iter()
        .find(|listed| listed["id"] == client.id.as_str())
        .expect("the client lists itself")["lastSeenAt"]
        .clone()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_is_seen_when_it_sends_a_request_on_any_path() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut relay = home.client("user_owner", "owner", 1).await;
    let mut local = home.client("user_member", "member", 2).await;

    assert!(last_seen(&home, &mut relay).await.is_string());
    let link = home.local_link();
    let sent = local.seal("r1", json!({ "type": "getSession" }));
    home.exchange_on(link, &local, &sent).await;
    assert!(last_seen(&home, &mut local).await.is_string());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_is_seen_at_most_once_a_few_minutes() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let id = Uuid::parse_str(&client.id).unwrap();
    use chrono::DurationRound;
    let a_minute_ago = (Utc::now() - chrono::Duration::minutes(1))
        .duration_trunc(chrono::Duration::seconds(1))
        .unwrap();
    test_support::set_access_client_last_seen(&home.state().home.db, id, a_minute_ago).await;

    assert_eq!(
        last_seen(&home, &mut client).await,
        json!(a_minute_ago.to_rfc3339())
    );

    let an_hour_ago = Utc::now() - chrono::Duration::hours(1);
    test_support::set_access_client_last_seen(&home.state().home.db, id, an_hour_ago).await;
    let seen = last_seen(&home, &mut client).await;
    let seen = chrono::DateTime::parse_from_rfc3339(seen.as_str().unwrap()).unwrap();
    assert!(seen > Utc::now() - chrono::Duration::minutes(1), "{seen}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_role_is_read_on_every_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_member", "member", 2).await;

    let sent = client.seal("r1", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["role"], "member");

    test_support::set_member_role(&home.state().home.db, "user_member", "owner").await;
    let sent = client.seal("r2", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["role"], "owner");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_membership_change_decides_the_very_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_member", "member", 2).await;
    let db = &home.state().home.db;

    let sent = client.seal(
        "r1",
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    );
    assert_eq!(
        error_code(&home.exchange(&client, &sent).await),
        "owner_required"
    );

    test_support::set_member_role(db, "user_member", "owner").await;
    let sent = client.seal(
        "r2",
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    );
    assert_eq!(
        home.exchange(&client, &sent).await["timezone"],
        "Europe/London"
    );

    test_support::set_member_role(db, "user_member", "member").await;
    let sent = client.seal(
        "r3",
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    );
    assert_eq!(
        error_code(&home.exchange(&client, &sent).await),
        "owner_required"
    );
    let sent = client.seal("r4", json!({ "type": "getHomeTimezone" }));
    assert!(home.exchange(&client, &sent).await["error"].is_null());

    test_support::set_member_status(db, "user_member", "suspended").await;
    let sent = client.seal("r5", json!({ "type": "getHomeTimezone" }));
    assert_eq!(
        error_code(&home.exchange(&client, &sent).await),
        "inactive_membership"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn envelopes_for_another_home_or_garbled_ones_are_dropped() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;

    let mut header = client.header("r1");
    header.controller_id = "nemu_00000000deadbeef".into();
    let sent = client.seal_with(header, &json!({ "type": "getSession" }), &client.signing);
    assert!(
        home.mailbox
            .deliver(RequestPath::RELAY, &sent.sealed)
            .await
            .is_none()
    );

    let mut sent = client.seal("r2", json!({ "type": "getSession" }));
    sent.sealed.enc = "!!".into();
    assert!(
        home.mailbox
            .deliver(RequestPath::RELAY, &sent.sealed)
            .await
            .is_none()
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retired_epoch_is_answered_with_the_current_one_and_readdressed() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let conn = home.state().home.db.get().await.unwrap();
    conn.interact(|conn| nemu_home::identity::set_string(conn, IDENTITY_EPOCH_SETTING, "2"))
        .await
        .unwrap()
        .unwrap();

    let sent = client.seal("r1", json!({ "type": "getSession" }));
    let reply = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "retired_epoch");
    assert_eq!(reply["error"]["details"]["identityEpoch"], 2);

    client.epoch = 2;
    let sent = client.seal("r1", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "session");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_new_identity_epoch_is_enforced_on_the_next_request_after_a_warm_one() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let sent = client.seal("r1", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "session");

    let conn = home.state().home.db.get().await.unwrap();
    conn.interact(|conn| nemu_home::identity::set_string(conn, IDENTITY_EPOCH_SETTING, "2"))
        .await
        .unwrap()
        .unwrap();

    let sent = client.seal("r2", json!({ "type": "getSession" }));
    let reply = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "retired_epoch");
    assert_eq!(reply["error"]["details"]["identityEpoch"], 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_envelope_past_its_expiry_and_skew_is_refused() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let action = json!({ "type": "createRoom", "name": "Late Room" });

    let mut header = client.header("r1");
    header.expires_at = now_ms() - CLOCK_SKEW - 1_000;
    let sent = client.seal_with(header, &action, &client.signing);
    let reply = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "request_expired");
    assert_eq!(home.count_rooms("Late Room").await, 0);

    let mut header = client.header("r2");
    header.expires_at = now_ms() - CLOCK_SKEW + 5_000;
    let sent = client.seal_with(header, &action, &client.signing);
    assert_eq!(home.exchange(&client, &sent).await["type"], "room");
    assert_eq!(home.count_rooms("Late Room").await, 1);
}

const CLOCK_SKEW: u64 = nemu_home::relay_crypto::envelope::CLOCK_SKEW_MS;

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn unknown_and_tombstoned_access_clients_are_told_to_pair_again() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let mut stranger = home.client("user_other", "member", 3).await;
    stranger.id = Uuid::new_v4().to_string();

    let sent = stranger.seal("r1", json!({ "type": "getSession" }));
    assert_eq!(
        error_code(&home.exchange(&stranger, &sent).await),
        "unknown_access_client"
    );

    let sent = client.seal("r2", json!({ "type": "revokeCurrent" }));
    assert_eq!(home.exchange(&client, &sent).await["ok"], true);
    let sent = client.seal("r3", json!({ "type": "getSession" }));
    let reply = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "tombstoned_access_client");
    assert!(
        reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Pair it again")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_whose_keys_were_revoked_is_told_to_pair_again() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut signing = home.client("user_signing", "owner", 1).await;
    let mut encryption = home.client("user_encryption", "member", 2).await;
    let db = &home.state().home.db;

    test_support::tombstone_keys(db, signing.signing.verifying_key().to_bytes(), [9; 32]).await;
    test_support::tombstone_keys(db, [8; 32], hpke::public_key(&[102; 32])).await;

    for client in [&mut signing, &mut encryption] {
        let sent = client.seal("r1", json!({ "type": "getSession" }));
        assert_eq!(
            error_code(&home.exchange(client, &sent).await),
            "tombstoned_access_client"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_request_signed_by_another_key_gets_no_reply() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let impostor = SigningKey::from_bytes(&[42u8; 32]);

    let header = client.header("r1");
    let sent = client.seal_with(
        header,
        &json!({ "type": "createRoom", "name": "Forged Room" }),
        &impostor,
    );
    assert!(
        home.mailbox
            .deliver(RequestPath::RELAY, &sent.sealed)
            .await
            .is_none()
    );
    assert_eq!(home.count_rooms("Forged Room").await, 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_tampered_request_earns_no_reply_its_sender_accepts() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let sent = client.seal("r1", json!({ "type": "createRoom", "name": "Tampered" }));

    let mut flipped = sent.sealed.clone();
    let mut signature = b64url_decode(&flipped.signature).unwrap();
    signature[0] ^= 1;
    flipped.signature = b64url_encode(&signature);
    let mut recounted = sent.sealed.clone();
    recounted.header.counter += 7;
    let mut extended = sent.sealed.clone();
    extended.header.expires_at += 60_000;
    for tampered in [flipped, recounted, extended] {
        assert!(
            home.mailbox
                .deliver(RequestPath::RELAY, &tampered)
                .await
                .is_none()
        );
    }

    let mut expired = sent.sealed.clone();
    expired.header.expires_at = now_ms() - CLOCK_SKEW - 1_000;
    let reply = home
        .mailbox
        .deliver(RequestPath::RELAY, &expired)
        .await
        .expect("an expired request is answered");
    assert_eq!(
        open_response(
            &reply,
            &sent.sealed,
            &sent.keys,
            &client.controller_signing_key
        )
        .unwrap_err(),
        RelayRejection::BadSignature
    );
    assert_eq!(home.count_rooms("Tampered").await, 0);

    assert_eq!(home.exchange(&client, &sent).await["type"], "room");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn one_counter_spans_both_paths() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let link = home.local_link();
    let first = client.seal(
        "first",
        json!({ "type": "createRoom", "name": "Path Room" }),
    );
    let second = client.seal("second", json!({ "type": "getSession" }));

    assert_eq!(
        home.exchange_on(link, &client, &second).await["type"],
        "session"
    );
    assert_eq!(home.exchange(&client, &first).await["type"], "room");

    let replayed = home.exchange_on(link, &client, &first).await;
    assert_eq!(error_code(&replayed), "replayed", "{replayed}");
    let replayed = home.exchange(&client, &second).await;
    assert_eq!(error_code(&replayed), "replayed", "{replayed}");
    assert_eq!(home.count_rooms("Path Room").await, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_replayed_counter_is_refused_even_after_a_restart() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let sent = client.seal("r1", json!({ "type": "createRoom", "name": "Once Room" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "room");

    let restarted = home.restart();
    let reply = restarted.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "replayed");
    assert_eq!(reply["error"]["details"]["highestCounter"], 1);
    assert_eq!(home.count_rooms("Once Room").await, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_replayed_request_is_refused_while_its_answer_is_cached() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let rooms = client.seal("r1", json!({ "type": "getRooms" }));
    assert_eq!(home.exchange(&client, &rooms).await["type"], "rooms");
    let members = client.seal("r2", json!({ "type": "listMembers" }));
    assert_eq!(home.exchange(&client, &members).await["type"], "members");
    let room = client.seal("r3", json!({ "type": "createRoom", "name": "Warm Room" }));
    assert_eq!(home.exchange(&client, &room).await["type"], "room");
    let rooms_again = client.seal("r4", json!({ "type": "getRooms" }));
    assert_eq!(home.exchange(&client, &rooms_again).await["type"], "rooms");

    for sent in [&rooms, &members, &room, &rooms_again] {
        let replayed = home.exchange(&client, sent).await;
        assert_eq!(error_code(&replayed), "replayed", "{replayed}");
        let replayed = home.exchange_on(home.local_link(), &client, sent).await;
        assert_eq!(error_code(&replayed), "replayed", "{replayed}");
    }
    assert_eq!(home.count_rooms("Warm Room").await, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_counter_behind_the_window_is_refused_with_the_highest_seen() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    client.counter = 99;
    let sent = client.seal("r1", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "session");

    client.counter = 0;
    let sent = client.seal("r2", json!({ "type": "getSession" }));
    let reply = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&reply), "outside_window");
    assert_eq!(reply["error"]["details"]["highestCounter"], 100);

    client.counter = 90;
    let sent = client.seal("r3", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "session");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_write_returns_its_stored_outcome_without_running_again() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let action = json!({ "type": "createRoom", "name": "Retry Room" });

    let first = client.seal("write-1", action.clone());
    let created = home.exchange(&client, &first).await;
    assert_eq!(created["type"], "room");

    let retry = client.seal("write-1", action);
    assert_eq!(home.restart().exchange(&client, &retry).await, created);
    assert_eq!(home.count_rooms("Retry Room").await, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_reused_request_id_with_a_different_body_is_refused() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;

    let first = client.seal("write-1", json!({ "type": "createRoom", "name": "First" }));
    assert_eq!(home.exchange(&client, &first).await["type"], "room");
    let other = client.seal("write-1", json!({ "type": "createRoom", "name": "Second" }));
    assert_eq!(
        error_code(&home.exchange(&client, &other).await),
        "request_id_reused"
    );
    assert_eq!(home.count_rooms("Second").await, 0);

    let mut other_client = home.client("user_two", "owner", 4).await;
    let theirs = other_client.seal("write-1", json!({ "type": "createRoom", "name": "Second" }));
    assert_eq!(home.exchange(&other_client, &theirs).await["type"], "room");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_command_returns_the_ledger_outcome_once() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let action = json!({
        "type": "command",
        "deviceId": Uuid::new_v4().to_string(),
        "payload": { "on": true },
    });

    let first = client.seal("cmd-1", action.clone());
    let outcome = home.exchange(&client, &first).await;
    assert_eq!(outcome["ok"], false);
    assert_eq!(error_code(&outcome), "device_not_found");
    let retry = client.seal("cmd-1", action);
    assert_eq!(home.exchange(&client, &retry).await, outcome);

    let ledger_id = store::command_ledger_id(client.id.parse().unwrap(), "cmd-1");
    let row = nemu_home::ledger::get(&home.state().home.db, &ledger_id)
        .await
        .unwrap();
    assert!(row.is_some(), "the Command ledger holds the Command once");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn reads_store_no_outcome() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;

    let sent = client.seal("read-1", json!({ "type": "getSession" }));
    assert_eq!(home.exchange(&client, &sent).await["role"], "owner");
    let sent = client.seal("read-1", json!({ "type": "listMembers" }));
    assert_eq!(home.exchange(&client, &sent).await["type"], "members");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn local_link_only_actions_are_refused_over_the_relay() {
    const RECOVERY_KEY: &str = "Replacing the Recovery Key needs this device on the Home network.";
    const LOCAL_BACKUP: &str = "Saving a local backup needs this device on the Home network.";
    const RESTORE: &str = "Restoring a Home needs this device on the Home network.";
    const CONTROLLER_WIFI: &str =
        "Changing the Controller's Wi-Fi needs this device on the Home network.";

    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;

    let tail = json!({ "type": "tailServiceLog", "service": "core" });
    let sent = client.seal("tail", tail);
    let refused = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&refused), "tail_needs_lan", "{refused}");

    for (action, message) in [
        (
            json!({ "type": "openUpdaterLink", "offer": "v=0" }),
            "The Updater link needs a Local link to the Controller.",
        ),
        (json!({ "type": "replaceRecoveryKey" }), RECOVERY_KEY),
        (json!({ "type": "saveLocalBackup" }), LOCAL_BACKUP),
        (
            json!({ "type": "readLocalBackup", "downloadId": "d", "offset": 0 }),
            LOCAL_BACKUP,
        ),
        (json!({ "type": "beginRestore", "confirm": true }), RESTORE),
        (
            json!({ "type": "uploadRestorePiece", "uploadId": "u", "offset": 0, "data": "" }),
            RESTORE,
        ),
        (
            json!({ "type": "restoreCloudBackup", "confirm": true }),
            RESTORE,
        ),
        (
            json!({ "type": "listControllerWifiNetworks" }),
            CONTROLLER_WIFI,
        ),
        (
            json!({ "type": "joinControllerWifi", "ssid": "home", "password": "hunter2" }),
            CONTROLLER_WIFI,
        ),
        (
            json!({ "type": "confirmControllerWifi", "changeId": "c" }),
            CONTROLLER_WIFI,
        ),
        (json!({ "type": "forgetControllerWifi" }), CONTROLLER_WIFI),
    ] {
        let sent = client.seal("relay", action);
        let refused = home.exchange(&client, &sent).await;
        assert_eq!(error_code(&refused), "unsupported_action", "{refused}");
        assert_eq!(refused["error"]["message"], message, "{refused}");
    }
}

#[derive(Default)]
struct RecordingMatter {
    commissioned: std::sync::Mutex<Vec<Value>>,
    renamed: std::sync::Mutex<Vec<(String, String)>>,
}

impl nemu_home::command_publisher::CommandPublisher for RecordingMatter {
    fn publish_set<'a>(
        &'a self,
        _protocol: nemu_home::devices::Protocol,
        _topic_id: &'a str,
        _payload: &'a Value,
        _command_id: &'a str,
    ) -> nemu_home::command_publisher::PublishFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    fn permit_join(&self, _seconds: u32) -> nemu_home::command_publisher::PublishFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn rename_device<'a>(
        &'a self,
        _protocol: nemu_home::devices::Protocol,
        from: &'a str,
        to: &'a str,
    ) -> nemu_home::command_publisher::PublishFuture<'a, ()> {
        self.renamed
            .lock()
            .unwrap()
            .push((from.to_string(), to.to_string()));
        Box::pin(async { Ok(()) })
    }

    fn remove_device<'a>(
        &'a self,
        _protocol: nemu_home::devices::Protocol,
        _external_id: &'a str,
    ) -> nemu_home::command_publisher::PublishFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    fn commission(&self, payload: Value) -> nemu_home::command_publisher::PublishFuture<'_, Value> {
        self.commissioned.lock().unwrap().push(payload);
        Box::pin(async { Ok(json!({ "status": "ok" })) })
    }

    fn cancel_commission(&self) -> nemu_home::command_publisher::PublishFuture<'_, Value> {
        Box::pin(async { Ok(json!({ "status": "ok" })) })
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn matter_commissioning_on_a_local_link_hands_the_code_to_the_matter_adapter() {
    let _home = test_support::HOME_TABLES.lock().await;
    let matter = Arc::new(RecordingMatter::default());
    let home = Home::with_commands(matter.clone()).await;
    let mut client = home.client("user_member", "member", 1).await;

    let sent = client.seal(
        "commission",
        json!({
            "type": "commissionMatter",
            "code": " 34970112332 ",
            "wifiSsid": "home",
            "wifiPassword": "hunter22",
        }),
    );
    let reply = home.exchange_on(home.local_link(), &client, &sent).await;

    assert_eq!(reply, json!({ "type": "commissionMatter", "ok": true }));
    assert_eq!(
        *matter.commissioned.lock().unwrap(),
        vec![json!({ "code": "34970112332", "wifiSsid": "home", "wifiPassword": "hunter22" })]
    );
}

const PAIRING_CODE: &str = "34970112332";
const WIFI_NAME: &str = "attic-network";
const WIFI_PASSWORD: &str = "hunter22-secret";

fn commission_matter() -> Value {
    json!({
        "type": "commissionMatter",
        "code": PAIRING_CODE,
        "wifiSsid": WIFI_NAME,
        "wifiPassword": WIFI_PASSWORD,
    })
}

async fn relay_commissionings(home: &Home, client: &Client) -> Vec<nemu_home::audit::AuditRow> {
    nemu_home::audit::list_recent(&home.state().home.db, 1_000)
        .await
        .unwrap()
        .into_iter()
        .filter(|row| {
            row.kind == "relay_commissioning" && row.detail["accessClientId"] == client.id.as_str()
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_each_commission_a_matter_device_over_the_relay() {
    let _home = test_support::HOME_TABLES.lock().await;
    let matter = Arc::new(RecordingMatter::default());
    let home = Home::with_commands(matter.clone()).await;

    for (role, seed) in [("owner", 1), ("member", 2)] {
        let user_id = format!("user_{role}");
        let mut client = home.client(&user_id, role, seed).await;
        let member = find_member_by_user_id(&home.state().home.db, &user_id)
            .await
            .unwrap()
            .unwrap();
        matter.commissioned.lock().unwrap().clear();

        let sent = client.seal("commission", commission_matter());
        let started = home.exchange(&client, &sent).await;
        let retry = client.seal("commission", commission_matter());
        let retried = home.exchange(&client, &retry).await;

        assert_eq!(started, json!({ "type": "commissionMatter", "ok": true }));
        assert_eq!(retried, started);
        assert_eq!(
            *matter.commissioned.lock().unwrap(),
            vec![json!({
                "code": PAIRING_CODE,
                "wifiSsid": WIFI_NAME,
                "wifiPassword": WIFI_PASSWORD,
            })]
        );

        let audited = relay_commissionings(&home, &client).await;
        assert_eq!(audited.len(), 1, "{audited:?}");
        assert_eq!(audited[0].actor_user_id.as_deref(), Some(user_id.as_str()));
        assert_eq!(
            audited[0].summary,
            format!("{role} started matter commissioning over Relay from phone")
        );
        assert_eq!(
            audited[0].detail,
            json!({
                "membershipId": member.id,
                "role": role,
                "accessClientId": client.id,
                "accessClientLabel": "phone",
                "protocol": "matter",
                "via": "relay",
            })
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_commissioning_started_over_the_relay_is_audited_as_relay_commissioning() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::with_commands(Arc::new(RecordingMatter::default())).await;
    let mut client = home.client("user_member", "member", 1).await;
    let permit_join = json!({ "type": "permitJoin", "seconds": 60 });

    for (request_id, action) in [
        ("matter", commission_matter()),
        ("zigbee", permit_join.clone()),
    ] {
        let sent = client.seal(request_id, action);
        let reply = home.exchange_on(home.local_link(), &client, &sent).await;
        assert_eq!(reply["ok"], true, "{reply}");
    }
    assert!(relay_commissionings(&home, &client).await.is_empty());

    let sent = client.seal("zigbee-relay", permit_join);
    assert_eq!(home.exchange(&client, &sent).await["ok"], true);
    let audited = relay_commissionings(&home, &client).await;
    assert_eq!(audited.len(), 1, "{audited:?}");
    assert_eq!(audited[0].detail["protocol"], "zigbee");
}

fn everything_convex_can_read(envelope: &impl serde::Serialize) -> Vec<u8> {
    let envelope = serde_json::to_value(envelope).unwrap();
    let mut readable = envelope.to_string().into_bytes();
    for opaque in ["enc", "ciphertext", "signature"] {
        if let Some(encoded) = envelope[opaque].as_str() {
            readable.extend(b64url_decode(encoded).unwrap());
        }
    }
    readable
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn no_pairing_code_or_wifi_credential_is_readable_in_a_relay_envelope() {
    let _home = test_support::HOME_TABLES.lock().await;
    let matter = Arc::new(RecordingMatter::default());
    let home = Home::with_commands(matter.clone()).await;
    let mut client = home.client("user_member", "member", 1).await;
    let wifi = json!({ "type": "matterWifi", "configured": true, "networkName": WIFI_NAME });

    for (request_id, action, expected) in [
        (
            "commission",
            commission_matter(),
            json!({ "type": "commissionMatter", "ok": true }),
        ),
        (
            "save",
            json!({
                "type": "saveMatterWifi",
                "wifiSsid": WIFI_NAME,
                "wifiPassword": WIFI_PASSWORD,
            }),
            wifi.clone(),
        ),
        ("read", json!({ "type": "getMatterWifi" }), wifi.clone()),
    ] {
        let sent = client.seal(request_id, action);
        let reply = home
            .mailbox
            .deliver(RequestPath::RELAY, &sent.sealed)
            .await
            .unwrap();
        for envelope in [
            everything_convex_can_read(&sent.sealed),
            everything_convex_can_read(&reply),
        ] {
            for secret in [PAIRING_CODE, WIFI_NAME, WIFI_PASSWORD, "Matter", "matter"] {
                assert!(
                    !envelope
                        .windows(secret.len())
                        .any(|bytes| bytes == secret.as_bytes()),
                    "{secret} is readable in {request_id}"
                );
            }
        }
        assert_eq!(client.open(&sent, Some(reply)), expected);
    }
    assert_eq!(matter.commissioned.lock().unwrap()[0]["code"], PAIRING_CODE);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_device_is_read_patched_and_its_outlet_renamed_on_either_path() {
    let _home = test_support::HOME_TABLES.lock().await;
    let matter = Arc::new(RecordingMatter::default());
    let home = Home::with_commands(matter.clone()).await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let external_id = format!("strip-{}", Uuid::new_v4());
    let strip = home
        .state()
        .home
        .registry
        .upsert_from_join(
            &home.state().home,
            nemu_home::devices::Protocol::Matter,
            &external_id,
            "Strip",
            None,
            None,
        )
        .await
        .unwrap();
    let device_id = strip.id.to_string();
    let sent = client.seal("room", json!({ "type": "createRoom", "name": "Den" }));
    let room = home.exchange(&client, &sent).await;
    let room_id = room["room"]["id"].as_str().unwrap().to_string();

    for (path, name) in [
        (RequestPath::RELAY, "Desk strip"),
        (home.local_link(), "Shelf strip"),
    ] {
        let sent = client.seal("get", json!({ "type": "getDevice", "deviceId": device_id }));
        let read = home.exchange_on(path, &client, &sent).await;
        assert_eq!(read["type"], "device", "{read}");
        assert_eq!(read["device"]["id"], device_id, "{read}");

        let sent = client.seal(
            &format!("patch-{name}"),
            json!({ "type": "patchDevice", "deviceId": device_id, "name": name, "roomId": room_id }),
        );
        let patched = home.exchange_on(path, &client, &sent).await;
        assert_eq!(patched["type"], "device", "{patched}");
        assert_eq!(patched["device"]["name"], name, "{patched}");
        assert_eq!(patched["device"]["roomId"], room_id.as_str(), "{patched}");

        let sent = client.seal(
            &format!("outlet-{name}"),
            json!({ "type": "patchOutlet", "deviceId": device_id, "outletId": "2", "name": name }),
        );
        let renamed = home.exchange_on(path, &client, &sent).await;
        assert_eq!(renamed, json!({ "type": "commandResult", "ok": true }));
        assert_eq!(
            matter.renamed.lock().unwrap().last(),
            Some(&(format!("{external_id}#2"), name.to_string()))
        );
    }

    let sent = client.seal(
        "unassign",
        json!({ "type": "patchDevice", "deviceId": device_id, "roomId": null }),
    );
    let unassigned = home.exchange(&client, &sent).await;
    assert_eq!(unassigned["device"]["name"], "Shelf strip", "{unassigned}");
    assert!(unassigned["device"].get("roomId").is_none(), "{unassigned}");

    let sent = client.seal(
        "missing",
        json!({ "type": "getDevice", "deviceId": Uuid::new_v4().to_string() }),
    );
    let missing = home.exchange(&client, &sent).await;
    assert_eq!(error_code(&missing), "device_not_found", "{missing}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn matter_wifi_is_saved_and_read_on_either_path_without_its_password() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;

    for (path, ssid) in [(home.local_link(), "attic"), (RequestPath::RELAY, "cellar")] {
        for (client, name) in [
            (&mut owner, format!("{ssid}-owner")),
            (&mut member, format!("{ssid}-member")),
        ] {
            let save = json!({
                "type": "saveMatterWifi",
                "wifiSsid": name,
                "wifiPassword": "hunter22",
            });
            let sent = client.seal(&format!("save-{name}"), save);
            let saved = home.exchange_on(path, client, &sent).await;
            let expected = json!({ "type": "matterWifi", "configured": true, "networkName": name });
            assert_eq!(saved, expected);

            let sent = client.seal("read", json!({ "type": "getMatterWifi" }));
            assert_eq!(home.exchange_on(path, client, &sent).await, expected);
        }
    }
}

use crate::watches::{CAPABILITY_WATCH_TTL, CapabilityPushes, Push};
use nemu_home::relay_crypto::envelope::{SealedPush, open_push};
use nemu_home::relay_crypto::replay::ReplayWindow;

struct Watching {
    sent: Sent,
    window: ReplayWindow,
}

impl Client {
    async fn watch(&mut self, home: &Home, request_id: &str, renews: Option<&str>) -> Watching {
        self.watch_on(home, RequestPath::RELAY, request_id, renews)
            .await
    }

    async fn watch_on(
        &mut self,
        home: &Home,
        path: RequestPath,
        request_id: &str,
        renews: Option<&str>,
    ) -> Watching {
        let mut action = json!({ "type": "watchCapabilityChanges" });
        if let Some(renews) = renews {
            action["renews"] = json!(renews);
        }
        let sent = self.seal(request_id, action);
        assert_eq!(
            home.exchange_on(path, self, &sent).await,
            json!({ "type": "capabilityWatchAck" })
        );
        Watching {
            sent,
            window: ReplayWindow::default(),
        }
    }

    fn open_push(&self, watching: &mut Watching, push: &SealedPush) -> Value {
        let (plaintext, window) = open_push(
            push,
            &watching.sent.sealed.header,
            &watching.sent.keys,
            &self.controller_signing_key,
            &watching.window,
        )
        .expect("the push opens with the watch's key and the pinned Controller key");
        watching.window = window;
        serde_json::from_slice(&plaintext).unwrap()
    }
}

fn change(home: &Home) -> nemu_home::events::DeviceEvent {
    nemu_home::events::DeviceEvent::from_capability_snapshot(
        home.state().home.capabilities.snapshot(),
    )
}

fn pushes_on<'a>(pushes: &'a [Push], watching: &Watching) -> Vec<&'a SealedPush> {
    on_watch(pushes.iter().map(|push| &push.sealed), watching)
}

fn on_watch<'a>(
    pushes: impl IntoIterator<Item = &'a SealedPush>,
    watching: &Watching,
) -> Vec<&'a SealedPush> {
    pushes
        .into_iter()
        .filter(|push| push.header.request_id == watching.sent.sealed.header.request_id)
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_change_is_sealed_to_the_watch_with_a_rising_counter() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let mut pushes = CapabilityPushes::new(home.state().clone());
    let mut watching = client.watch(&home, "w1", None).await;
    let event = change(&home);

    let only_sealed = |pushes: Vec<Push>| -> Vec<SealedPush> {
        pushes.into_iter().map(|push| push.sealed).collect()
    };
    let first = only_sealed(pushes.seal(&event).await);
    let second = only_sealed(pushes.seal(&event).await);
    assert_eq!((first.len(), second.len()), (1, 1));
    assert_eq!(first[0].header.counter, 1);
    assert_eq!(second[0].header.counter, 2);
    assert_eq!(first[0].header.access_client_id, client.id);
    assert_eq!(first[0].header.request_id, "w1");

    let on_the_wire = serde_json::to_value(&first[0]).unwrap();
    let mut keys: Vec<_> = on_the_wire.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["ciphertext", "header", "signature"]);
    assert!(!on_the_wire.to_string().contains("capabilitySnapshot"));

    let expected = serde_json::to_value(&event).unwrap();
    assert_eq!(client.open_push(&mut watching, &first[0]), expected);
    assert_eq!(client.open_push(&mut watching, &second[0]), expected);
    assert!(
        open_push(
            &first[0],
            &watching.sent.sealed.header,
            &watching.sent.keys,
            &client.controller_signing_key,
            &watching.window,
        )
        .is_err()
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_renewal_replaces_only_the_watch_it_names() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let mut pushes = CapabilityPushes::new(home.state().clone());
    let tab_a = client.watch(&home, "tab-a-1", None).await;
    let mut tab_b = client.watch(&home, "tab-b-1", None).await;
    let mut tab_a_renewed = client.watch(&home, "tab-a-2", Some("tab-a-1")).await;

    let sealed = pushes.seal(&change(&home)).await;
    assert_eq!(sealed.len(), 2);
    assert!(pushes_on(&sealed, &tab_a).is_empty());
    let on_renewed = pushes_on(&sealed, &tab_a_renewed);
    assert_eq!(on_renewed[0].header.counter, 1);
    client.open_push(&mut tab_a_renewed, on_renewed[0]);
    let on_b = pushes_on(&sealed, &tab_b);
    client.open_push(&mut tab_b, on_b[0]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_watch_ends_at_its_ttl() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let mut pushes = CapabilityPushes::new(home.state().clone());
    client.watch(&home, "w1", None).await;

    let later =
        std::time::Instant::now() + CAPABILITY_WATCH_TTL + std::time::Duration::from_secs(1);
    assert!(pushes.seal_at(&change(&home), later).await.is_empty());
    assert!(pushes.seal(&change(&home)).await.is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_an_access_client_ends_its_watch_at_once() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_owner_2", "owner", 2).await;
    let mut pushes = CapabilityPushes::new(home.state().clone());
    phone.watch(&home, "phone-w", None).await;
    let laptop_watch = laptop.watch(&home, "laptop-w", None).await;

    let sent = phone.seal("r1", json!({ "type": "revokeCurrent" }));
    assert_eq!(home.exchange(&phone, &sent).await["ok"], true);

    let sealed = pushes.seal(&change(&home)).await;
    assert_eq!(sealed.len(), 1, "only the laptop still watches");
    assert_eq!(pushes_on(&sealed, &laptop_watch).len(), 1);

    let sent = phone.seal("phone-w2", json!({ "type": "watchCapabilityChanges" }));
    assert_eq!(
        error_code(&home.exchange(&phone, &sent).await),
        "tombstoned_access_client"
    );
    assert_eq!(pushes.seal(&change(&home)).await.len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn removing_a_member_ends_their_watches_at_once() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let mut pushes = CapabilityPushes::new(home.state().clone());
    let owner_watch = owner.watch(&home, "owner-w", None).await;
    member.watch(&home, "member-w", None).await;

    let member_id = find_member_by_user_id(&home.state().home.db, "user_member")
        .await
        .unwrap()
        .expect("the Member exists")
        .id;
    let sent = owner.seal(
        "r1",
        json!({ "type": "removeMember", "memberId": member_id.to_string() }),
    );
    assert_eq!(home.exchange(&owner, &sent).await["ok"], true);

    let sealed = pushes.seal(&change(&home)).await;
    assert_eq!(sealed.len(), 1);
    assert_eq!(pushes_on(&sealed, &owner_watch).len(), 1);
}

use nemu_home::commissioning_progress::{
    CommissioningFailureReason, CommissioningProgress, CommissioningStep,
    parse_commissioning_progress,
};
use nemu_home::events::DeviceEvent;
use nemu_home::pairing::outbox::ConvexDeployment;

use crate::watches::RelayPush;

fn push_loop(home: &Home) -> tokio::sync::mpsc::Receiver<RelayPush> {
    let (out, sealed) = tokio::sync::mpsc::channel(16);
    tokio::spawn(CapabilityPushes::new(home.state().clone()).run(out));
    sealed
}

async fn next_relay_push(sealed: &mut tokio::sync::mpsc::Receiver<RelayPush>) -> RelayPush {
    tokio::time::timeout(std::time::Duration::from_secs(5), sealed.recv())
        .await
        .expect("a push within 5 s")
        .expect("the push loop is running")
}

async fn next_push(sealed: &mut tokio::sync::mpsc::Receiver<RelayPush>) -> SealedPush {
    let (deployment, push) = next_relay_push(sealed).await;
    assert_eq!(deployment, ConvexDeployment::Production);
    push
}

async fn next_link_push(pushes: &mut crate::Pushes) -> SealedPush {
    tokio::time::timeout(std::time::Duration::from_secs(5), pushes.recv())
        .await
        .expect("a push within 5 s")
        .expect("the link is open")
}

fn adapter_step(home: &Home, payload: Value) {
    let progress = parse_commissioning_progress(&payload.to_string()).unwrap();
    home.state()
        .home
        .emit(DeviceEvent::CommissioningStep(progress));
}

const STEPS: [&str; 3] = ["discovering", "connecting", "verifying"];

fn step(n: usize) -> Value {
    json!({ "status": "active", "step": STEPS[n] })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_push_goes_down_an_open_local_link_and_never_also_over_the_relay() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_member", "member", 2).await;
    let mut relay = push_loop(&home);
    let mut phone_on_relay = phone.watch(&home, "phone-relay", None).await;
    let mut laptop_on_relay = laptop.watch(&home, "laptop-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;

    for (n, name) in STEPS.iter().enumerate().take(2) {
        adapter_step(&home, step(n));
        let on_link = next_link_push(&mut link_pushes).await;
        assert_eq!(phone.open_push(&mut phone_on_link, &on_link)["step"], *name);
        let on_relay = next_push(&mut relay).await;
        assert_eq!(on_relay.header.request_id, "laptop-relay");
        assert_eq!(
            laptop.open_push(&mut laptop_on_relay, &on_relay)["step"],
            *name
        );
    }
    assert!(
        relay.try_recv().is_err(),
        "the phone's push also went over the Relay"
    );

    drop(link_pushes);
    adapter_step(&home, step(2));
    let mut by_watch = std::collections::HashMap::new();
    for _ in 0..2 {
        let push = next_push(&mut relay).await;
        by_watch.insert(push.header.request_id.clone(), push);
    }
    assert_eq!(
        phone.open_push(&mut phone_on_relay, &by_watch["phone-relay"])["step"],
        STEPS[2]
    );
    assert_eq!(
        laptop.open_push(&mut laptop_on_relay, &by_watch["laptop-relay"])["step"],
        STEPS[2]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_home_timezone_or_location_change_is_pushed_to_every_watcher() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    test_support::clear_home_timezone_and_location(&home.state().home.db).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let mut relay = push_loop(&home);
    let mut owner_watch = owner.watch(&home, "owner-relay", None).await;
    let mut member_watch = member.watch(&home, "member-relay", None).await;

    for (n, (action, pushed)) in [
        (
            json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
            "homeTimezoneChanged",
        ),
        (
            json!({ "type": "setHomeLocation", "latitude": 51.5, "longitude": -0.1 }),
            "homeLocationChanged",
        ),
        (
            json!({ "type": "clearHomeLocation" }),
            "homeLocationChanged",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let sent = owner.seal(&format!("change-{n}"), action);
        home.exchange(&owner, &sent).await;
        let mut by_watch = std::collections::HashMap::new();
        for _ in 0..2 {
            let push = next_push(&mut relay).await;
            by_watch.insert(push.header.request_id.clone(), push);
        }
        assert_eq!(
            owner.open_push(&mut owner_watch, &by_watch["owner-relay"]),
            json!({ "type": pushed })
        );
        assert_eq!(
            member.open_push(&mut member_watch, &by_watch["member-relay"]),
            json!({ "type": pushed })
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_watch_started_through_the_canary_convex_pushes_through_it() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut relay = push_loop(&home);
    let mut phone_on_canary = phone
        .watch_on(
            &home,
            RequestPath::Relay(ConvexDeployment::Canary),
            "phone-canary",
            None,
        )
        .await;

    adapter_step(&home, step(0));

    let (deployment, push) = next_relay_push(&mut relay).await;
    assert_eq!(deployment, ConvexDeployment::Canary);
    assert_eq!(
        phone.open_push(&mut phone_on_canary, &push)["step"],
        STEPS[0]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_approval_request_is_pushed_to_each_approver_down_one_path() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let mut other = home.client("user_other", "member", 3).await;
    let mut relay = push_loop(&home);
    let mut owner_watch = owner.watch(&home, "owner-relay", None).await;
    member.watch(&home, "member-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut member_on_link = member
        .watch_on(&home, RequestPath::LocalLink(link), "member-link", None)
        .await;
    other.watch(&home, "other-relay", None).await;

    let approval_id =
        test_support::request_approval(&home.state().home, "user_member", "new phone", 9).await;

    let on_link = member.open_push(&mut member_on_link, &next_link_push(&mut link_pushes).await);
    assert_eq!(on_link["type"], "accessClientApproval", "{on_link}");
    assert_eq!(on_link["approval"]["approvalId"], approval_id.as_str());
    assert_eq!(on_link["approval"]["state"], "pending");
    let on_relay = next_push(&mut relay).await;
    assert_eq!(on_relay.header.request_id, "owner-relay");
    let for_owner = owner.open_push(&mut owner_watch, &on_relay);
    assert_eq!(for_owner, on_link);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        relay.try_recv().is_err(),
        "an extra push went over the Relay"
    );

    let sent = owner.seal(
        "decide",
        json!({ "type": "decideAccessClientApproval", "approvalId": approval_id, "decision": "deny" }),
    );
    assert_eq!(
        home.exchange(&owner, &sent).await["approval"]["state"],
        "denied"
    );
    let decided = member.open_push(&mut member_on_link, &next_link_push(&mut link_pushes).await);
    assert_eq!(decided["approval"]["state"], "denied", "{decided}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_approval_request_skips_a_watcher_whose_keys_were_tombstoned() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut tombstoned = home.client("user_owner_2", "owner", 2).await;
    home.client("user_member", "member", 3).await;
    let mut relay = push_loop(&home);
    let mut owner_watch = owner.watch(&home, "owner-relay", None).await;
    tombstoned.watch(&home, "tombstoned-relay", None).await;
    test_support::tombstone_keys(
        &home.state().home.db,
        tombstoned.signing.verifying_key().to_bytes(),
        [9; 32],
    )
    .await;

    test_support::request_approval(&home.state().home, "user_member", "new phone", 9).await;

    let pushed = next_push(&mut relay).await;
    assert_eq!(pushed.header.request_id, "owner-relay");
    assert_eq!(
        owner.open_push(&mut owner_watch, &pushed)["type"],
        "accessClientApproval"
    );
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(
        relay.try_recv().is_err(),
        "the tombstoned Access Client was pushed the approval"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn commissioning_progress_is_sealed_on_the_capability_watch() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let mut owner_watch = owner.watch(&home, "owner-w", None).await;
    let mut member_watch = member.watch(&home, "member-w", None).await;
    let mut sealed = push_loop(&home);

    adapter_step(&home, json!({ "status": "active", "step": "discovering" }));
    adapter_step(
        &home,
        json!({ "status": "failed", "step": "configuring_network", "reason": "network_rejected" }),
    );

    let mut pushes = Vec::new();
    for _ in 0..4 {
        pushes.push(next_push(&mut sealed).await);
    }
    let on_owner = on_watch(&pushes, &owner_watch);
    let on_member = on_watch(&pushes, &member_watch);
    assert_eq!((on_owner.len(), on_member.len()), (2, 2));
    assert_eq!(
        on_owner
            .iter()
            .map(|p| p.header.counter)
            .collect::<Vec<_>>(),
        [1, 2]
    );

    for push in &pushes {
        let on_the_wire = serde_json::to_value(push).unwrap().to_string();
        for clear in ["commissioningStep", "discovering", "configuring_network"] {
            assert!(!on_the_wire.contains(clear), "{on_the_wire}");
        }
    }

    let discovering =
        json!({ "type": "commissioningStep", "status": "active", "step": "discovering" });
    let failed = json!({
        "type": "commissioningStep",
        "status": "failed",
        "step": "configuring_network",
        "reason": "network_rejected",
    });
    for (client, watching, pushes) in [
        (&owner, &mut owner_watch, &on_owner),
        (&member, &mut member_watch, &on_member),
    ] {
        assert_eq!(client.open_push(watching, pushes[0]), discovering);
        assert_eq!(client.open_push(watching, pushes[1]), failed);
    }

    let event = change(&home);
    let next = CapabilityPushes::new(home.state().clone())
        .seal(&event)
        .await;
    let next = pushes_on(&next, &owner_watch);
    assert_eq!(next[0].header.counter, 3);
    assert_eq!(
        owner.open_push(&mut owner_watch, next[0]),
        serde_json::to_value(&event).unwrap()
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn no_pairing_code_passcode_or_wifi_credential_reaches_a_watch() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut client = home.client("user_owner", "owner", 1).await;
    let mut watching = client.watch(&home, "w1", None).await;
    let mut sealed = push_loop(&home);

    let secrets = [
        ("code", "34970112332"),
        ("pairingCode", "MT:Y.K9042C00KA0648G00"),
        ("passcode", "20202021"),
        ("wifiSsid", "home-ssid"),
        ("wifiPassword", "hunter2"),
        ("message", "pairing code 34970112332 refused"),
    ];
    for (key, value) in secrets {
        let mut payload = json!({ "status": "active", "step": "configuring_network" });
        payload[key] = json!(value);
        assert!(parse_commissioning_progress(&payload.to_string()).is_err());
    }
    for progress in [
        CommissioningProgress::Active {
            step: CommissioningStep::ConfiguringNetwork,
        },
        CommissioningProgress::Completed {},
        CommissioningProgress::Failed {
            step: CommissioningStep::ConfiguringNetwork,
            reason: CommissioningFailureReason::NetworkRejected,
        },
    ] {
        home.state()
            .home
            .emit(DeviceEvent::CommissioningStep(progress));
        let push = next_push(&mut sealed).await;
        let opened = client.open_push(&mut watching, &push);
        let mut keys: Vec<_> = opened.as_object().unwrap().keys().cloned().collect();
        keys.retain(|key| !["type", "status", "step", "reason"].contains(&key.as_str()));
        assert!(keys.is_empty(), "{opened}");
        let text = format!("{opened}{}", serde_json::to_string(&push).unwrap());
        for (_, secret) in secrets {
            assert!(!text.contains(secret), "{text}");
        }
    }
}

use crate::registration::{
    ControllerSession, ControllerSessions, ConvexAuthTransport, RegisterBody, SessionBody,
};

struct Unreachable;

type Never<'a, T> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, String>> + Send + 'a>>;

impl ConvexAuthTransport for Unreachable {
    fn challenge<'a>(&'a self, _controller_id: &'a str) -> Never<'a, String> {
        Box::pin(std::future::pending())
    }

    fn register<'a>(&'a self, _body: &'a RegisterBody) -> Never<'a, ControllerSession> {
        Box::pin(std::future::pending())
    }

    fn session<'a>(&'a self, _body: &'a SessionBody) -> Never<'a, ControllerSession> {
        Box::pin(std::future::pending())
    }
}

impl Home {
    fn offline(self) -> Self {
        let mut state = self.mailbox.state;
        let sessions = ControllerSessions::new(
            Box::new(Unreachable),
            state.home.identity.clone(),
            Some(state.home.system.clone()),
        );
        state.convex = Some(crate::ConvexLink {
            site_url: "https://127.0.0.1:9".to_string(),
            sessions: Arc::new(sessions),
            live: Arc::new(crate::live::ConvexLive::new("https://127.0.0.1:9")),
        });
        Self {
            mailbox: Mailbox { state },
        }
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn local_link_pushes_flow_with_no_convex_configured() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    crate::spawn_relay_loop(home.state().clone(), None);
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;

    adapter_step(&home, step(0));
    let push = next_link_push(&mut link_pushes).await;
    assert_eq!(phone.open_push(&mut phone_on_link, &push)["step"], STEPS[0]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn local_link_pushes_keep_flowing_while_convex_is_unreachable() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await.offline();
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_member", "member", 2).await;
    crate::spawn_relay_loop(home.state().clone(), None);
    let _laptop_on_relay = laptop.watch(&home, "laptop-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;

    for n in 0..crate::client::PUSH_QUEUE * 2 {
        let name = STEPS[n % STEPS.len()];
        adapter_step(&home, step(n % STEPS.len()));
        let push = next_link_push(&mut link_pushes).await;
        assert_eq!(phone.open_push(&mut phone_on_link, &push)["step"], name);
    }
}

struct Retired;

impl ConvexAuthTransport for Retired {
    fn challenge<'a>(&'a self, _controller_id: &'a str) -> Never<'a, String> {
        Box::pin(async { Err(crate::registration::REPLACED.to_string()) })
    }

    fn register<'a>(&'a self, _body: &'a RegisterBody) -> Never<'a, ControllerSession> {
        Box::pin(async { Err(crate::registration::REPLACED.to_string()) })
    }

    fn session<'a>(&'a self, _body: &'a SessionBody) -> Never<'a, ControllerSession> {
        Box::pin(async { Err(crate::registration::REPLACED.to_string()) })
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_convex_loops_end_once_convex_retires_this_controller() {
    let _home = test_support::HOME_TABLES.lock().await;
    let mut state = Home::new().await.mailbox.state;
    let sessions = Arc::new(ControllerSessions::new(
        Box::new(Retired),
        state.home.identity.clone(),
        None,
    ));
    let link = crate::ConvexLink {
        site_url: "https://127.0.0.1:9".to_string(),
        sessions: sessions.clone(),
        live: Arc::new(crate::live::ConvexLive::new("https://127.0.0.1:9")),
    };
    state.convex = Some(link.clone());
    let deployment = nemu_home::pairing::outbox::ConvexDeployment::Production;
    let mut loops = Vec::from(crate::client::spawn_publishers(&state, &link, deployment));
    loops.push(crate::claim_window::spawn_claim_window_reports(
        state.home.clone(),
        &link.site_url,
        sessions.clone(),
    ));

    assert!(sessions.register_with_convex().await.is_err());

    for task in loops {
        tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("a Convex loop still runs after retirement")
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_automation_change_is_pushed_to_every_watch_with_its_id_only() {
    use nemu_home::devices::{DeviceType, Protocol};

    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_member", "member", 2).await;
    let mut relay = push_loop(&home);
    let mut laptop_on_relay = laptop.watch(&home, "laptop-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;
    let state = &home.state().home;
    let light = state
        .registry
        .upsert_from_join(
            state,
            Protocol::Zigbee,
            "0xa416000000000011",
            "Hall light",
            Some(DeviceType::Light),
            None,
        )
        .await
        .unwrap()
        .id;
    let door = state
        .registry
        .upsert_from_join(
            state,
            Protocol::Zigbee,
            "0xa416000000000012",
            "Hall door",
            Some(DeviceType::Contact),
            None,
        )
        .await
        .unwrap()
        .id;
    let automation = json!({
        "name": "Hall",
        "enabled": true,
        "triggers": [{ "kind": "state", "deviceId": door, "field": "contact",
            "match": { "kind": "equals", "value": false } }],
        "conditions": [],
        "actions": [{ "deviceId": light, "payload": { "state": "ON" } }],
    });

    let sent = laptop.seal(
        "create",
        json!({ "type": "createAutomation", "automation": automation }),
    );
    let created = home.exchange(&laptop, &sent).await;
    let id = created["automation"]["id"].clone();
    assert!(id.is_string(), "{created}");

    let writes = [
        (None, "created"),
        (
            Some(
                json!({ "type": "updateAutomation", "automationId": id, "automation": automation }),
            ),
            "updated",
        ),
        (
            Some(json!({ "type": "setAutomationEnabled", "automationId": id, "enabled": false })),
            "updated",
        ),
        (
            Some(json!({ "type": "deleteAutomation", "automationId": id })),
            "deleted",
        ),
    ];
    for (n, (action, change)) in writes.into_iter().enumerate() {
        if let Some(action) = action {
            let sent = phone.seal(&format!("write-{n}"), action);
            let reply = home
                .exchange_on(RequestPath::LocalLink(link), &phone, &sent)
                .await;
            assert_ne!(reply["ok"], false, "{reply}");
        }
        let expected = json!({ "type": "automationChanged", "automationId": id, "change": change });
        let on_link = next_link_push(&mut link_pushes).await;
        assert_eq!(phone.open_push(&mut phone_on_link, &on_link), expected);
        let on_relay = next_push(&mut relay).await;
        assert_eq!(laptop.open_push(&mut laptop_on_relay, &on_relay), expected);
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn schedules_pausing_or_resuming_is_pushed_to_every_watch() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_member", "member", 2).await;
    let mut relay = push_loop(&home);
    let mut laptop_on_relay = laptop.watch(&home, "laptop-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;

    home.state()
        .home
        .emit(nemu_home::events::DeviceEvent::AutomationAttentionChanged);

    let expected = json!({ "type": "automationAttentionChanged" });
    let on_link = next_link_push(&mut link_pushes).await;
    assert_eq!(phone.open_push(&mut phone_on_link, &on_link), expected);
    let on_relay = next_push(&mut relay).await;
    assert_eq!(laptop.open_push(&mut laptop_on_relay, &on_relay), expected);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_lagged_event_stream_tells_every_watch_to_read_again() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut phone = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_member", "member", 2).await;
    let mut laptop_on_relay = laptop.watch(&home, "laptop-relay", None).await;
    let (link, mut link_pushes) = home.state().open_links.open();
    let mut phone_on_link = phone
        .watch_on(&home, RequestPath::LocalLink(link), "phone-link", None)
        .await;
    let pushes = CapabilityPushes::new(home.state().clone());
    for _ in 0..1_024 {
        home.state()
            .home
            .emit(nemu_home::events::DeviceEvent::HomeLocationChanged);
    }
    let (out, mut relay) = tokio::sync::mpsc::channel(16);
    tokio::spawn(pushes.run(out));

    let expected = json!({ "type": "homeEventsMissed" });
    let on_link = next_link_push(&mut link_pushes).await;
    assert_eq!(phone.open_push(&mut phone_on_link, &on_link), expected);
    let on_relay = next_push(&mut relay).await;
    assert_eq!(laptop.open_push(&mut laptop_on_relay, &on_relay), expected);
}
