//! Seam 1 (NEM-259 spec), NEM-261: a Service log snapshot through Core's
//! HTTP router and its Relay handler, with a fake Log reader.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use futures_util::{SinkExt, StreamExt};
use nemu_home::relay_crypto::envelope::{RequestHeader, open_response, seal_request};
use nemu_home::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
    ServiceLogTail,
};
use nemu_relay::handler::{INITIAL_IDENTITY_EPOCH, RequestPath, handle_sealed_request};
use serde_json::json;
use tokio::io::DuplexStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

use super::local_access_tests::{CONTROLLER_ID, Client, identity_body, pair};
use super::system_status_tests::{Household, household, relay_action, service};

/// The Log reader, as a test scripts it: what a snapshot returns, the
/// requests it was asked, and the tails it is feeding.
pub(super) struct FakeLogReader {
    snapshot: Mutex<Result<ServiceLogSnapshot, LogReaderFailure>>,
    asked: Mutex<Vec<(LoggedService, Option<DateTime<Utc>>)>>,
    tails: Mutex<Vec<tokio::sync::mpsc::Sender<String>>>,
    /// A service whose tail doesn't start until the test releases it.
    slow: Mutex<Option<(LoggedService, Arc<tokio::sync::Notify>)>>,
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
            slow: Mutex::default(),
        })
    }

    fn failing(failure: LogReaderFailure) -> Arc<Self> {
        Arc::new(Self {
            snapshot: Mutex::new(Err(failure)),
            asked: Mutex::default(),
            tails: Mutex::default(),
            slow: Mutex::default(),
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

    /// Holds `service`'s next tail start until the returned handle is
    /// notified, as a busy Docker would.
    fn slow_to_start(&self, service: LoggedService) -> Arc<tokio::sync::Notify> {
        let release = Arc::new(tokio::sync::Notify::new());
        *self.slow.lock().unwrap() = Some((service, release.clone()));
        release
    }

    /// How many tails Core still reads.
    fn live_tails(&self) -> usize {
        self.tails
            .lock()
            .unwrap()
            .iter()
            .filter(|tail| !tail.is_closed())
            .count()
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
        let slow = self
            .slow
            .lock()
            .unwrap()
            .take_if(|(held, _)| *held == service)
            .map(|(_, release)| release);
        Box::pin(async move {
            if let Some(release) = slow {
                release.notified().await;
            }
            answer
        })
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
        owner_session,
        member_session,
    } = household().await;
    Household {
        home: home.with_service_log(logs),
        host,
        owner,
        owner_session,
        member_session,
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_gets_a_service_log_snapshot_over_lan() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started", "coordinator ready"], false);
    let household = reading_logs(logs.clone()).await;

    let (status, body) = household
        .home
        .call(
            "GET",
            "/api/system/logs/zigbee?since=2026-11-30T10:00:00Z",
            Some(&household.owner_session),
            None,
        )
        .await;

    assert_eq!(status, StatusCode::OK, "{body}");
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
async fn a_member_is_refused_a_service_log_over_lan() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started"], false);
    let household = reading_logs(logs.clone()).await;

    let (status, body) = household
        .home
        .call(
            "GET",
            "/api/system/logs/zigbee",
            Some(&household.member_session),
            None,
        )
        .await;

    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"]["code"], "owner_required", "{body}");
    assert!(logs.asked().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_gets_a_service_log_snapshot_over_relay_and_a_member_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["matter commissioned", "fabric ready"], false);
    let household = reading_logs(logs.clone()).await;
    let member = pair(
        &household.home,
        83,
        identity_body("member-1", "member@example.com"),
    )
    .await;

    let owner = service_log_over_relay(
        &household,
        &household.owner,
        1,
        json!({ "type": "getServiceLog", "service": "matter", "since": "2026-11-30T10:00:00Z" }),
    )
    .await;
    let refused = service_log_over_relay(
        &household,
        &member,
        1,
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

async fn service_log_over_relay(
    household: &Household,
    client: &Client,
    counter: u64,
    action: serde_json::Value,
) -> serde_json::Value {
    relay_action(&household.home, client, counter, action).await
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
async fn a_full_snapshot_and_its_truncated_flag_pass_through_over_lan() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let lines = full_snapshot();
    let logs =
        FakeLogReader::answering(&lines.iter().map(String::as_str).collect::<Vec<_>>(), true);
    let household = reading_logs(logs).await;

    let (status, body) = household
        .home
        .call(
            "GET",
            "/api/system/logs/core",
            Some(&household.owner_session),
            None,
        )
        .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "lines": lines, "truncated": true }));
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
    let reply = handle_sealed_request(&household.home.relay(), RequestPath::Relay, &sealed)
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

    for (counter, service) in (1..).zip(["relayLink", "convexLink", "wifi"]) {
        let (status, body) = household
            .home
            .call(
                "GET",
                &format!("/api/system/logs/{service}"),
                Some(&household.owner_session),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{service}: {body}");
        assert_eq!(body["error"]["code"], "no_service_log", "{service}: {body}");

        let over_relay = service_log_over_relay(
            &household,
            &household.owner,
            counter,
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

    let (status, body) = household
        .home
        .call(
            "GET",
            "/api/system/logs/mqttBroker",
            Some(&household.owner_session),
            None,
        )
        .await;
    let over_relay = service_log_over_relay(
        &household,
        &household.owner,
        1,
        json!({ "type": "getServiceLog", "service": "mqttBroker" }),
    )
    .await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["error"]["code"], "log_reader_unavailable", "{body}");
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

    let (status, body) = household
        .home
        .call(
            "GET",
            "/api/system/logs/zigbee",
            Some(&household.owner_session),
            None,
        )
        .await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(body["error"]["code"], "service_log_unreadable", "{body}");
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
        1,
        json!({ "type": "tailServiceLog", "service": "core" }),
    )
    .await;

    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "tail_needs_lan", "{refused}");
    assert!(logs.asked().is_empty());
}

type Socket = WebSocketStream<DuplexStream>;

async fn send(socket: &mut Socket, message: serde_json::Value) {
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .unwrap();
}

/// The next message that answers a client request, skipping the Device and
/// health events every socket gets.
async fn next_reply(socket: &mut Socket) -> serde_json::Value {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let message = socket.next().await.expect("socket open").unwrap();
            let Message::Text(text) = message else {
                continue;
            };
            let message: serde_json::Value = serde_json::from_str(&text).unwrap();
            if message.get("requestId").is_some() {
                return message;
            }
        }
    })
    .await
    .expect("a reply")
}

async fn start_tail(socket: &mut Socket, request_id: &str, service: &str) -> serde_json::Value {
    send(
        socket,
        json!({ "type": "tailServiceLog", "requestId": request_id, "service": service }),
    )
    .await;
    next_reply(socket).await
}

fn started(request_id: &str, lines: &[&str]) -> serde_json::Value {
    json!({
        "type": "serviceLogTailStarted",
        "requestId": request_id,
        "lines": lines,
        "truncated": false,
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owners_lan_tail_starts_with_the_snapshot_then_appends_lines_until_closed() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started"], true);
    let household = reading_logs(logs.clone()).await;
    let mut socket = household.home.websocket(&household.owner_session).await;

    send(
        &mut socket,
        json!({
            "type": "tailServiceLog",
            "requestId": "tail-1",
            "service": "zigbee",
            "since": "2026-11-30T10:00:00Z",
        }),
    )
    .await;
    assert_eq!(
        next_reply(&mut socket).await,
        json!({
            "type": "serviceLogTailStarted",
            "requestId": "tail-1",
            "lines": ["zigbee started"],
            "truncated": true,
        })
    );
    logs.append("coordinator ready").await;
    logs.append("permit join on").await;
    assert_eq!(
        next_reply(&mut socket).await,
        json!({ "type": "serviceLogLine", "requestId": "tail-1", "line": "coordinator ready" })
    );
    assert_eq!(
        next_reply(&mut socket).await,
        json!({ "type": "serviceLogLine", "requestId": "tail-1", "line": "permit join on" })
    );

    send(
        &mut socket,
        json!({ "type": "endServiceLogTail", "requestId": "tail-1" }),
    )
    .await;
    assert_eq!(
        next_reply(&mut socket).await,
        json!({ "type": "serviceLogTailEnded", "requestId": "tail-1", "reason": "closed" })
    );
    assert_eq!(logs.live_tails(), 0);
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
async fn a_member_is_refused_a_lan_tail() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["never read"], false);
    let household = reading_logs(logs.clone()).await;
    let mut socket = household.home.websocket(&household.member_session).await;

    let refused = start_tail(&mut socket, "tail-1", "core").await;

    assert_eq!(refused["type"], "commandResult", "{refused}");
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "owner_required", "{refused}");
    assert!(logs.asked().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_fifth_tail_on_a_controller_is_refused_until_a_lan_connection_drops() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["core started"], false);
    let household = reading_logs(logs.clone()).await;
    let mut laptop = household.home.websocket(&household.owner_session).await;
    let mut phone = household.home.websocket(&household.owner_session).await;

    for request_id in ["tail-1", "tail-2", "tail-3"] {
        assert_eq!(
            start_tail(&mut laptop, request_id, "core").await,
            started(request_id, &["core started"])
        );
    }
    assert_eq!(
        start_tail(&mut phone, "tail-4", "zigbee").await,
        started("tail-4", &["core started"])
    );
    let refused = start_tail(&mut phone, "tail-5", "matter").await;
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "tail_limit_reached", "{refused}");
    assert_eq!(logs.live_tails(), 4);

    drop(laptop);
    let reopened = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let reply = start_tail(&mut phone, "tail-6", "matter").await;
            if reply["ok"] != false {
                return reply;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the dropped socket's tails end");

    assert_eq!(reopened, started("tail-6", &["core started"]));
    assert_eq!(logs.live_tails(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_tail_ends_after_thirty_minutes_without_a_word_from_its_client() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&[], false);
    let household = reading_logs(logs.clone()).await;
    let mut socket = household.home.websocket(&household.owner_session).await;
    assert_eq!(
        start_tail(&mut socket, "tail-1", "core").await,
        started("tail-1", &[])
    );
    tokio::time::pause();

    tokio::time::advance(std::time::Duration::from_secs(29 * 60)).await;
    let again = start_tail(&mut socket, "tail-1", "core").await;
    assert_eq!(again["error"]["code"], "tail_already_running", "{again}");
    tokio::time::advance(std::time::Duration::from_secs(29 * 60)).await;
    logs.append("still here").await;
    assert_eq!(
        next_reply(&mut socket).await,
        json!({ "type": "serviceLogLine", "requestId": "tail-1", "line": "still here" })
    );
    tokio::time::advance(std::time::Duration::from_secs(60)).await;

    assert_eq!(
        next_reply(&mut socket).await,
        json!({ "type": "serviceLogTailEnded", "requestId": "tail-1", "reason": "idle" })
    );
    assert_eq!(logs.live_tails(), 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_slow_tail_start_holds_up_nothing_else_on_its_socket() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["started"], false);
    let release = logs.slow_to_start(LoggedService::Core);
    let household = reading_logs(logs.clone()).await;
    let mut socket = household.home.websocket(&household.owner_session).await;

    send(
        &mut socket,
        json!({ "type": "tailServiceLog", "requestId": "slow", "service": "core" }),
    )
    .await;
    assert_eq!(
        start_tail(&mut socket, "quick", "zigbee").await,
        started("quick", &["started"])
    );
    release.notify_one();

    assert_eq!(next_reply(&mut socket).await, started("slow", &["started"]));
}
