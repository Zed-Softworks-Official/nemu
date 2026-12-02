//! Service logs (ADR-0042) as Controller requests: a snapshot on either
//! path, and a live tail on a Local link whose lines are sealed pushes on
//! that link. Ported from Core's LAN WebSocket tests.

use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use nemu_home::relay_crypto::replay::ReplayWindow;
use nemu_home::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
    ServiceLogTail,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{Client, Home, RequestPath, Watching, error_code, next_link_push};
use nemu_home::test_support;

/// The Log reader, as a test scripts it: what a snapshot returns, the
/// requests it was asked, and the tails it is feeding.
struct FakeLogReader {
    snapshot: ServiceLogSnapshot,
    asked: Mutex<Vec<(LoggedService, Option<DateTime<Utc>>)>>,
    tails: Mutex<Vec<mpsc::Sender<String>>>,
}

impl FakeLogReader {
    fn answering(lines: &[&str], truncated: bool) -> Arc<Self> {
        Arc::new(Self {
            snapshot: ServiceLogSnapshot {
                lines: lines.iter().map(ToString::to_string).collect(),
                truncated,
            },
            asked: Mutex::default(),
            tails: Mutex::default(),
        })
    }

    fn asked(&self) -> Vec<(LoggedService, Option<DateTime<Utc>>)> {
        self.asked.lock().unwrap().clone()
    }

    /// Appends `line` to every log being tailed.
    async fn append(&self, line: &str) {
        let tails = self.tails.lock().unwrap().clone();
        for tail in tails {
            let _ = tail.send(line.to_string()).await;
        }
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
        let answer = Ok::<_, LogReaderFailure>(self.snapshot.clone());
        Box::pin(async move { answer })
    }

    fn tail(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogTail> {
        self.asked.lock().unwrap().push((service, since));
        let (sender, lines) = mpsc::channel(16);
        self.tails.lock().unwrap().push(sender);
        let snapshot = self.snapshot.clone();
        Box::pin(async move { Ok(ServiceLogTail { snapshot, lines }) })
    }

    fn answers(&self) -> std::pin::Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async { true })
    }
}

async fn reading(logs: &Arc<FakeLogReader>) -> Home {
    let logs = logs.clone();
    Home::configured(move |home| home.service_log = logs).await
}

/// One open Local link, as its listener reads it.
struct Link {
    path: RequestPath,
    pushes: crate::Pushes,
}

fn link(home: &Home) -> Link {
    let (id, pushes) = home.state().local_links.open();
    Link {
        path: RequestPath::LocalLink(id),
        pushes,
    }
}

impl Client {
    /// Starts a tail on `link`. The tail's pushes open with its request's
    /// keys, as a watch's do.
    async fn tail(&mut self, home: &Home, link: &Link, request: Value) -> (Value, Watching) {
        let request_id = request["requestId"].as_str().unwrap().to_string();
        let mut action = request;
        action["type"] = json!("tailServiceLog");
        action.as_object_mut().unwrap().remove("requestId");
        let sent = self.seal(&request_id, action);
        let reply = home.exchange_on(link.path, self, &sent).await;
        let tail = Watching {
            sent,
            window: ReplayWindow::default(),
        };
        (reply, tail)
    }
}

fn started(request_id: &str, lines: &[&str], truncated: bool) -> Value {
    json!({
        "type": "serviceLogTailStarted",
        "requestId": request_id,
        "lines": lines,
        "truncated": truncated,
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owners_tail_starts_with_the_snapshot_then_pushes_lines_down_its_link_until_ended() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["zigbee started"], true);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut link = link(&home);

    let (reply, mut tail) = owner
        .tail(
            &home,
            &link,
            json!({ "requestId": "tail-1", "service": "zigbee", "since": "2026-11-30T10:00:00Z" }),
        )
        .await;
    assert_eq!(reply, started("tail-1", &["zigbee started"], true));

    logs.append("coordinator ready").await;
    logs.append("permit join on").await;
    for line in ["coordinator ready", "permit join on"] {
        let push = next_link_push(&mut link.pushes).await;
        assert_eq!(push.header.request_id, "tail-1");
        assert_eq!(
            owner.open_push(&mut tail, &push),
            json!({ "type": "serviceLogLine", "requestId": "tail-1", "line": line })
        );
    }

    let sent = owner.seal(
        "end-1",
        json!({ "type": "endServiceLogTail", "requestId": "tail-1" }),
    );
    assert_eq!(
        home.exchange_on(link.path, &owner, &sent).await,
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
async fn a_member_is_refused_a_tail() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["never read"], false);
    let home = reading(&logs).await;
    let mut member = home.client("user_member", "member", 2).await;
    let link = link(&home);

    let (refused, _) = member
        .tail(
            &home,
            &link,
            json!({ "requestId": "tail-1", "service": "core" }),
        )
        .await;

    assert_eq!(error_code(&refused), "owner_required", "{refused}");
    assert!(logs.asked().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn closing_a_local_link_ends_its_tails() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&[], false);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let link = link(&home);
    let (reply, _) = owner
        .tail(
            &home,
            &link,
            json!({ "requestId": "tail-1", "service": "core" }),
        )
        .await;
    assert_eq!(reply, started("tail-1", &[], false));

    drop(link);

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while logs.live_tails() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the closed link's tail ends");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_fifth_tail_on_a_controller_is_refused_until_a_local_link_closes() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["core started"], false);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let laptop = link(&home);
    let phone = link(&home);

    for request_id in ["tail-1", "tail-2", "tail-3"] {
        let (reply, _) = owner
            .tail(
                &home,
                &laptop,
                json!({ "requestId": request_id, "service": "core" }),
            )
            .await;
        assert_eq!(reply, started(request_id, &["core started"], false));
    }
    let (reply, _) = owner
        .tail(
            &home,
            &phone,
            json!({ "requestId": "tail-4", "service": "zigbee" }),
        )
        .await;
    assert_eq!(reply, started("tail-4", &["core started"], false));
    let (refused, _) = owner
        .tail(
            &home,
            &phone,
            json!({ "requestId": "tail-5", "service": "matter" }),
        )
        .await;
    assert_eq!(error_code(&refused), "tail_limit_reached", "{refused}");
    assert_eq!(logs.live_tails(), 4);

    drop(laptop);
    let mut attempt = 0;
    let reopened = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            attempt += 1;
            let (reply, _) = owner
                .tail(
                    &home,
                    &phone,
                    json!({ "requestId": format!("tail-6-{attempt}"), "service": "matter" }),
                )
                .await;
            if error_code(&reply) != "tail_limit_reached" {
                return reply;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the closed link's tails end");

    assert_eq!(reopened["type"], "serviceLogTailStarted", "{reopened}");
    assert_eq!(logs.live_tails(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_an_access_client_ends_its_tails_at_once() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&[], false);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let link = link(&home);
    let (reply, _) = owner
        .tail(
            &home,
            &link,
            json!({ "requestId": "tail-1", "service": "core" }),
        )
        .await;
    assert_eq!(reply, started("tail-1", &[], false));

    let sent = owner.seal("revoke", json!({ "type": "revokeCurrent" }));
    assert_eq!(
        home.exchange_on(link.path, &owner, &sent).await,
        json!({ "type": "commandResult", "ok": true })
    );

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while logs.live_tails() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the revoked Access Client's tail ends");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_tail_that_missed_revocations_ends_unless_its_access_client_is_still_active() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&[], false);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut laptop = home.client("user_owner_2", "owner", 2).await;
    let mut link = link(&home);
    let mut tails = Vec::new();
    for (client, request_id) in [(&mut owner, "tail-1"), (&mut laptop, "tail-2")] {
        let (reply, tail) = client
            .tail(
                &home,
                &link,
                json!({ "requestId": request_id, "service": "core" }),
            )
            .await;
        assert_eq!(reply, started(request_id, &[], false));
        tails.push(tail);
    }
    // Both tails are reading their revocations before the flood.
    logs.append("ready").await;
    for _ in 0..2 {
        next_link_push(&mut link.pushes).await;
    }

    // The owner is revoked while every tail is too far behind to hear it.
    test_support::delete_access_client_quietly(&home.state().home.db, owner.id.parse().unwrap())
        .await;
    test_support::flood_revocations(&home.state().home, 200);

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while logs.live_tails() > 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the revoked Access Client's tail ends");
    logs.append("still here").await;
    let push = next_link_push(&mut link.pushes).await;
    assert_eq!(push.header.request_id, "tail-2");
    assert_eq!(logs.live_tails(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_tail_ends_after_thirty_minutes_without_a_word_from_its_client_on_its_link() {
    let _home = test_support::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&[], false);
    let home = reading(&logs).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut link = link(&home);
    let (reply, mut tail) = owner
        .tail(
            &home,
            &link,
            json!({ "requestId": "tail-1", "service": "core" }),
        )
        .await;
    assert_eq!(reply, started("tail-1", &[], false));
    tokio::time::pause();

    tokio::time::advance(std::time::Duration::from_secs(29 * 60)).await;
    let sent = owner.seal("still-here", json!({ "type": "getSession" }));
    assert_eq!(
        home.exchange_on(link.path, &owner, &sent).await["type"],
        "session"
    );
    tokio::time::advance(std::time::Duration::from_secs(29 * 60)).await;
    // A line pushed to the client is not a word from it.
    logs.append("still here").await;
    let push = next_link_push(&mut link.pushes).await;
    assert_eq!(
        owner.open_push(&mut tail, &push),
        json!({ "type": "serviceLogLine", "requestId": "tail-1", "line": "still here" })
    );
    tokio::time::advance(std::time::Duration::from_secs(60)).await;

    let push = next_link_push(&mut link.pushes).await;
    assert_eq!(
        owner.open_push(&mut tail, &push),
        json!({ "type": "serviceLogTailEnded", "requestId": "tail-1", "reason": "idle" })
    );
    assert_eq!(logs.live_tails(), 0);
}
