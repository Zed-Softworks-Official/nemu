//! Seam 1 (NEM-259 spec), NEM-261: a Service log snapshot through Core's
//! Local link and its Relay handler, with a fake Log reader. Tails down a
//! Local link are tested with the Relay handler (`handler_tests/service_log.rs`).
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use nemu_home::relay_crypto::envelope::{RequestHeader, open_response, seal_request};
use nemu_home::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
    ServiceLogTail,
};
use nemu_relay::handler::{INITIAL_IDENTITY_EPOCH, RequestPath, handle_sealed_request};
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Client, body_of, code};
use super::system_status_tests::{Household, household, service};

/// The Log reader, as a test scripts it: what a snapshot returns, the
/// requests it was asked, and the tails it is feeding.
pub(super) struct FakeLogReader {
    snapshot: Mutex<Result<ServiceLogSnapshot, LogReaderFailure>>,
    asked: Mutex<Vec<(LoggedService, Option<DateTime<Utc>>)>>,
    tails: Mutex<Vec<tokio::sync::mpsc::Sender<String>>>,
}

impl FakeLogReader {
    pub(super) fn answering(lines: &[&str], truncated: bool) -> Arc<Self> {
        Arc::new(Self {
            snapshot: Mutex::new(Ok(ServiceLogSnapshot {
                lines: lines.iter().map(ToString::to_string).collect(),
                truncated,
            })),
            asked: Mutex::default(),
            tails: Mutex::default(),
        })
    }

    fn failing(failure: LogReaderFailure) -> Arc<Self> {
        Arc::new(Self {
            snapshot: Mutex::new(Err(failure)),
            asked: Mutex::default(),
            tails: Mutex::default(),
        })
    }

    fn asked(&self) -> Vec<(LoggedService, Option<DateTime<Utc>>)> {
        self.asked.lock().unwrap().clone()
    }

    /// Appends `line` to every log being tailed.
    pub(super) async fn append(&self, line: &str) {
        let tails = self.tails.lock().unwrap().clone();
        for tail in tails {
            let _ = tail.send(line.to_string()).await;
        }
    }
}

impl ServiceLogReader for FakeLogReader {
    fn snapshot(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogSnapshot> {
        self.asked.lock().unwrap().push((service, since));
        let answer = self.snapshot.lock().unwrap().clone();
        Box::pin(async move { answer })
    }

    fn tail(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogTail> {
        self.asked.lock().unwrap().push((service, since));
        let answer = self.snapshot.lock().unwrap().clone().map(|snapshot| {
            let (sender, lines) = tokio::sync::mpsc::channel(16);
            self.tails.lock().unwrap().push(sender);
            ServiceLogTail { snapshot, lines }
        });
        Box::pin(async move { answer })
    }

    fn answers(&self) -> std::pin::Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        let answers = *self.snapshot.lock().unwrap() != Err(LogReaderFailure::Unavailable);
        Box::pin(async move { answers })
    }
}

async fn reading_logs(logs: Arc<FakeLogReader>) -> Household {
    let Household {
        home,
        host,
        owner,
        member,
    } = household().await;
    Household {
        home: home.with_service_log(logs),
        host,
        owner,
        member,
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_gets_a_service_log_snapshot_over_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started", "coordinator ready"], false);
    let household = reading_logs(logs.clone()).await;

    let body = snapshot(
        &household,
        &household.owner,
        json!({ "type": "getServiceLog", "service": "zigbee", "since": "2026-11-30T10:00:00Z" }),
    )
    .await;

    assert_eq!(
        body,
        json!({ "lines": ["zigbee started", "coordinator ready"], "truncated": false })
    );
    assert_eq!(
        logs.asked(),
        [(
            LoggedService::Zigbee,
            Some("2026-11-30T10:00:00Z".parse().unwrap())
        )]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_is_refused_a_service_log_over_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started"], false);
    let household = reading_logs(logs.clone()).await;

    let reply = household
        .home
        .ask(
            &household.member,
            json!({ "type": "getServiceLog", "service": "zigbee" }),
        )
        .await;

    assert_eq!(code(&reply), "owner_required", "{reply}");
    assert!(logs.asked().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_gets_a_service_log_snapshot_over_relay_and_a_member_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["matter commissioned", "fabric ready"], false);
    let household = reading_logs(logs.clone()).await;

    let owner = service_log_over_relay(
        &household,
        &household.owner,
        json!({ "type": "getServiceLog", "service": "matter", "since": "2026-11-30T10:00:00Z" }),
    )
    .await;
    let refused = service_log_over_relay(
        &household,
        &household.member,
        json!({ "type": "getServiceLog", "service": "matter" }),
    )
    .await;

    assert_eq!(
        owner,
        json!({
            "type": "serviceLogSnapshot",
            "lines": ["matter commissioned", "fabric ready"],
            "truncated": false,
        })
    );
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "owner_required", "{refused}");
    assert_eq!(
        logs.asked(),
        [(
            LoggedService::Matter,
            Some("2026-11-30T10:00:00Z".parse().unwrap())
        )]
    );
}

async fn service_log_over_relay(household: &Household, client: &Client, action: Value) -> Value {
    household.home.ask_over_relay(client, action).await
}

/// The snapshot `client` is given over a Local link, without its `type`.
async fn snapshot(household: &Household, client: &Client, action: Value) -> Value {
    body_of(
        household.home.ask(client, action).await,
        "serviceLogSnapshot",
    )
}

/// Convex refuses a Relay reply whose ciphertext is longer than this.
const MAX_OPAQUE_CHARS: usize = 256 * 1024;

/// 500 lines of 524 bytes: both of the Log reader's caps, nearly full.
fn full_snapshot() -> Vec<String> {
    (0..500)
        .map(|n| format!("{n:04} {}", "x".repeat(519)))
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_full_snapshot_over_a_local_link_keeps_its_newest_lines_and_its_truncated_flag() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let lines = full_snapshot();
    let logs =
        FakeLogReader::answering(&lines.iter().map(String::as_str).collect::<Vec<_>>(), true);
    let household = reading_logs(logs).await;

    let body = snapshot(
        &household,
        &household.owner,
        json!({ "type": "getServiceLog", "service": "core" }),
    )
    .await;

    // A Local link carries the same sealed reply as the Relay, so it keeps
    // the same newest lines.
    assert_eq!(body["truncated"], true);
    let kept: Vec<String> = serde_json::from_value(body["lines"].clone()).unwrap();
    assert!(kept.len() > 300, "only {} lines kept", kept.len());
    assert_eq!(kept, lines[lines.len() - kept.len()..]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_full_snapshot_over_relay_keeps_its_newest_lines_in_a_reply_convex_accepts() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let lines = full_snapshot();
    let logs =
        FakeLogReader::answering(&lines.iter().map(String::as_str).collect::<Vec<_>>(), false);
    let household = reading_logs(logs).await;

    let (ciphertext, reply) = sealed_relay_reply(
        &household,
        json!({ "type": "getServiceLog", "service": "core" }),
    )
    .await;

    assert!(ciphertext <= MAX_OPAQUE_CHARS, "{ciphertext} chars");
    assert_eq!(reply["type"], "serviceLogSnapshot");
    assert_eq!(reply["truncated"], true);
    let kept: Vec<String> = serde_json::from_value(reply["lines"].clone()).unwrap();
    assert!(kept.len() > 300, "only {} lines kept", kept.len());
    assert_eq!(kept, lines[lines.len() - kept.len()..]);
}

/// The Owner's `action` over Relay: the reply ciphertext's length, as
/// Convex sees it, and the opened reply.
async fn sealed_relay_reply(
    household: &Household,
    action: serde_json::Value,
) -> (usize, serde_json::Value) {
    let client = &household.owner;
    let header = RequestHeader {
        controller_id: CONTROLLER_ID.into(),
        identity_epoch: INITIAL_IDENTITY_EPOCH,
        access_client_id: client.access_client_id.clone(),
        request_id: "request-full".into(),
        counter: 1,
        expires_at: u64::try_from(Utc::now().timestamp_millis()).unwrap() + 20_000,
    };
    let action = action.to_string();
    let (sealed, keys) = seal_request(
        header,
        action.as_bytes(),
        &client.pinned.encryption_key,
        &client.signing,
    )
    .unwrap();
    let reply = handle_sealed_request(&household.home.relay(), RequestPath::RELAY, &sealed)
        .await
        .expect("Core answers over Relay");
    let ciphertext = serde_json::to_value(&reply).unwrap()["ciphertext"]
        .as_str()
        .unwrap()
        .len();
    let plaintext = open_response(&reply, &sealed, &keys, &client.pinned.signing_key).unwrap();
    (ciphertext, serde_json::from_slice(&plaintext).unwrap())
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_service_that_is_not_a_process_has_no_service_log() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["never read"], false);
    let household = reading_logs(logs.clone()).await;

    for service in ["relayLink", "convexLink", "wifi"] {
        let over_link = household
            .home
            .ask(
                &household.owner,
                json!({ "type": "getServiceLog", "service": service }),
            )
            .await;
        assert_eq!(code(&over_link), "no_service_log", "{service}: {over_link}");

        let over_relay = service_log_over_relay(
            &household,
            &household.owner,
            json!({ "type": "getServiceLog", "service": service }),
        )
        .await;
        assert_eq!(
            over_relay["error"]["code"], "no_service_log",
            "{service}: {over_relay}"
        );
    }
    assert!(logs.asked().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unreachable_log_reader_is_its_own_error_whatever_the_service_status() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::failing(LogReaderFailure::Unavailable);
    let household = reading_logs(logs).await;
    household.home.state.health.set_mqtt(true);

    let over_link = household
        .home
        .ask(
            &household.owner,
            json!({ "type": "getServiceLog", "service": "mqttBroker" }),
        )
        .await;
    let over_relay = service_log_over_relay(
        &household,
        &household.owner,
        json!({ "type": "getServiceLog", "service": "mqttBroker" }),
    )
    .await;

    assert_eq!(code(&over_link), "log_reader_unavailable", "{over_link}");
    assert_eq!(
        over_relay["error"]["code"], "log_reader_unavailable",
        "{over_relay}"
    );
    let health = household.status().await;
    assert_eq!(service(&health, "mqttBroker")["status"], "up");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_log_the_log_reader_cannot_read_is_not_the_log_reader_being_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::failing(LogReaderFailure::Unreadable("docker is down".into()));
    let household = reading_logs(logs).await;

    let reply = household
        .home
        .ask(
            &household.owner,
            json!({ "type": "getServiceLog", "service": "zigbee" }),
        )
        .await;

    assert_eq!(code(&reply), "service_log_unreadable", "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_log_reader_is_a_service_in_controller_health() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let answering = reading_logs(FakeLogReader::answering(&[], false)).await;
    let up = answering.status().await;
    drop(answering);
    let silent = reading_logs(FakeLogReader::failing(LogReaderFailure::Unavailable)).await;
    let down = silent.status().await;

    assert_eq!(service(&up, "logReader")["status"], "up", "{up}");
    assert_eq!(service(&down, "logReader")["status"], "down", "{down}");
    assert_eq!(service(&down, "logReader")["level"], "critical", "{down}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_tail_over_relay_is_refused_because_it_needs_lan() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["never read"], false);
    let household = reading_logs(logs.clone()).await;

    let refused = service_log_over_relay(
        &household,
        &household.owner,
        json!({ "type": "tailServiceLog", "service": "core" }),
    )
    .await;

    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "tail_needs_lan", "{refused}");
    assert!(logs.asked().is_empty());
}
