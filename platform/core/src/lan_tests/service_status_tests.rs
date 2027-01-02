use std::future::Future;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use axum::http::StatusCode;
use chrono::Duration;
use nemu_home::relay_crypto::wire::b64url_encode;
use nemu_relay::registration::{
    ControllerSession, ControllerSessions, ConvexAuthTransport, RegisterBody, SessionBody,
};
use serde_json::{Value, json};

use super::system_status_tests::{Household, household, service};
use crate::updater_control::SocketUpdater;

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

struct FakeConvex {
    reachable: Arc<AtomicBool>,
}

impl FakeConvex {
    fn answer<T>(&self, value: T) -> Result<T, String> {
        if self.reachable.load(Ordering::SeqCst) {
            Ok(value)
        } else {
            Err("/controllers/session request failed: unreachable".to_string())
        }
    }

    fn session(&self) -> Result<ControllerSession, String> {
        self.answer(ControllerSession {
            token: "session".to_string(),
            expires_at: chrono::Utc::now().timestamp_millis() + 60 * 60 * 1000,
        })
    }
}

impl ConvexAuthTransport for FakeConvex {
    fn challenge<'a>(&'a self, _controller_id: &'a str) -> BoxFuture<'a, String> {
        Box::pin(async move { self.answer(b64url_encode(&[7; 32])) })
    }

    fn register<'a>(&'a self, _body: &'a RegisterBody) -> BoxFuture<'a, ControllerSession> {
        Box::pin(async move { self.session() })
    }

    fn session<'a>(&'a self, _body: &'a SessionBody) -> BoxFuture<'a, ControllerSession> {
        Box::pin(async move { self.session() })
    }
}

fn sessions_with(household: &Household, reachable: &Arc<AtomicBool>) -> ControllerSessions {
    let state = &household.home.state;
    ControllerSessions::new(
        Box::new(FakeConvex {
            reachable: reachable.clone(),
        }),
        state.identity.clone(),
        Some(state.system.clone()),
    )
}

async fn status_of(household: &Household, name: &str) -> String {
    let body = household.status().await;
    service(&body, name)["status"].as_str().unwrap().to_string()
}

fn listed(body: &Value, name: &str) -> bool {
    body["services"]
        .as_array()
        .unwrap()
        .iter()
        .any(|report| report["service"] == name)
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_relay_link_is_listed_only_once_a_relay_is_configured() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    assert!(!listed(&household.status().await, "relayLink"));

    household.home.state.health.set_relay(false);
    assert_eq!(status_of(&household, "relayLink").await, "down");
}

const VALKEY_DATABASE_OF_ITS_OWN: u8 = 3;

async fn with_valkey(url: &str) -> Household {
    let mut household = household().await;
    let valkey = Arc::new(crate::valkey_cache::ValkeyCache::new(url).unwrap());
    household.home.state.cache = nemu_home::test_support::cache_over(valkey);
    household.home = household.home.rebuilt();
    household
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database and Valkey created by the verification script"]
async fn valkey_is_listed_only_once_core_has_one_and_follows_its_pings() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    assert!(!listed(&household().await.status().await, "valkey"));

    let url = std::env::var("CACHE_TEST_VALKEY_URL")
        .expect("CACHE_TEST_VALKEY_URL must name a throwaway Valkey");
    let answering = with_valkey(&format!("{url}/{VALKEY_DATABASE_OF_ITS_OWN}")).await;
    assert_eq!(status_of(&answering, "valkey").await, "up");

    let nobody = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = nobody.local_addr().unwrap().port();
    drop(nobody);
    let silent = with_valkey(&format!("redis://127.0.0.1:{port}")).await;
    assert_eq!(status_of(&silent, "valkey").await, "down");
}

async fn probe(household: &Household) -> Value {
    let (status, body) = household.home.call("GET", "/api/health").await;
    assert_eq!(status, StatusCode::OK);
    body
}

async fn renew(sessions: &ControllerSessions) -> Result<String, String> {
    sessions.invalidate().await;
    sessions.token().await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_wifi_adapter_is_listed_once_it_reports_and_then_follows_its_health() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    assert!(!listed(&household.status().await, "wifi"));

    household.home.state.health.set_wifi(false);
    assert_eq!(status_of(&household, "wifi").await, "down");

    household.home.state.health.set_wifi(true);
    assert_eq!(status_of(&household, "wifi").await, "up");

    household.home.state.health.set_wifi(false);
    assert_eq!(status_of(&household, "wifi").await, "down");
}

struct AnsweringUpdater {
    path: PathBuf,
}

impl AnsweringUpdater {
    fn start() -> Self {
        let path = std::env::temp_dir().join(format!(
            "nemu-updater-{}-{}.sock",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let listener = UnixListener::bind(&path).unwrap();
        std::thread::spawn(move || {
            let mut downloading = Vec::new();
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut request = String::new();
                if BufReader::new(&stream).read_line(&mut request).is_err() {
                    continue;
                }
                if request.trim() != r#"{"op":"localStatus"}"# {
                    downloading.push(stream);
                    continue;
                }
                let reply = json!({
                    "ok": true,
                    "status": {
                        "platformVersion": "0.4.9",
                        "channel": "stable",
                        "os": {
                            "osVersion": "0.2.0",
                            "board": "pi5",
                            "osRelease": { "result": "notChecked" },
                            "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
                        },
                    },
                });
                let _ = writeln!(stream, "{reply}");
            }
        });
        Self { path }
    }
}

impl Drop for AnsweringUpdater {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_updater_is_down_when_its_socket_does_not_answer() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    let updater = AnsweringUpdater::start();
    household.home.state.updater = Arc::new(SocketUpdater::new(&updater.path));
    household.home = household.home.rebuilt();
    assert_eq!(status_of(&household, "updater").await, "up");

    drop(updater);

    assert_eq!(status_of(&household, "updater").await, "down");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_down_updater_keeps_the_last_release_it_reported() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    let updater = AnsweringUpdater::start();
    household.home.state.updater = Arc::new(SocketUpdater::new(&updater.path));
    household.home = household.home.rebuilt();
    let identity = household.status().await["identity"].clone();
    assert_eq!(identity["platformVersion"], "0.4.9");
    assert_eq!(identity["osVersion"], "0.2.0");

    drop(updater);

    let body = household.status().await;
    assert_eq!(service(&body, "updater")["status"], "down");
    assert_eq!(body["identity"]["platformVersion"], "0.4.9");
    assert_eq!(body["identity"]["osVersion"], "0.2.0");
    assert_eq!(body["identity"]["releaseChannel"], "stable");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_hung_manifest_download_leaves_the_updater_up_with_its_release() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    let updater = AnsweringUpdater::start();
    household.home.state.updater = Arc::new(SocketUpdater::new(&updater.path));
    household.home = household.home.rebuilt();

    let started = std::time::Instant::now();
    let body = household.status().await;

    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(service(&body, "updater")["status"], "up");
    assert_eq!(body["identity"]["platformVersion"], "0.4.9");
    assert_eq!(body["identity"]["releaseChannel"], "stable");
}

struct HungUpdater {
    path: PathBuf,
    calls: Arc<AtomicUsize>,
}

impl HungUpdater {
    fn start() -> Self {
        let path = std::env::temp_dir().join(format!(
            "nemu-updater-hung-{}-{}.sock",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let listener = UnixListener::bind(&path).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                counted.fetch_add(1, Ordering::SeqCst);
                held.push(stream);
            }
        });
        Self { path, calls }
    }
}

impl Drop for HungUpdater {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_hung_updater_is_down_within_seconds_after_one_call() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    let updater = HungUpdater::start();
    household.home.state.updater = Arc::new(SocketUpdater::new(&updater.path));
    household.home = household.home.rebuilt();

    let started = std::time::Instant::now();
    let body = household.status().await;

    assert!(started.elapsed() < std::time::Duration::from_secs(10));
    assert_eq!(service(&body, "updater")["status"], "down");
    assert_eq!(updater.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn without_a_relay_the_convex_link_is_listed_once_convex_succeeds() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let reachable = Arc::new(AtomicBool::new(false));
    let sessions = sessions_with(&household, &reachable);
    assert!(!listed(&household.status().await, "convexLink"));

    assert!(sessions.token().await.is_err());
    assert!(!listed(&household.status().await, "convexLink"));

    reachable.store(true, Ordering::SeqCst);
    renew(&sessions).await.unwrap();
    assert_eq!(status_of(&household, "convexLink").await, "up");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_configured_relay_with_no_convex_success_shows_the_convex_link_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;

    household.home.state.health.set_relay(false);

    assert_eq!(status_of(&household, "convexLink").await, "down");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_convex_link_goes_degraded_then_down_as_session_renewals_go_stale() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let clock = &household.home.state.system;
    let reachable = Arc::new(AtomicBool::new(true));
    let sessions = sessions_with(&household, &reachable);

    sessions.token().await.unwrap();
    assert_eq!(status_of(&household, "convexLink").await, "up");

    reachable.store(false, Ordering::SeqCst);
    clock.advance(Duration::minutes(5) - Duration::seconds(1));
    assert!(renew(&sessions).await.is_err());
    assert_eq!(status_of(&household, "convexLink").await, "up");
    clock.advance(Duration::seconds(1));
    assert_eq!(status_of(&household, "convexLink").await, "degraded");
    clock.advance(Duration::minutes(10) - Duration::seconds(1));
    assert_eq!(status_of(&household, "convexLink").await, "degraded");
    clock.advance(Duration::seconds(1));
    assert_eq!(status_of(&household, "convexLink").await, "down");

    reachable.store(true, Ordering::SeqCst);
    renew(&sessions).await.unwrap();
    assert_eq!(status_of(&household, "convexLink").await, "up");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_live_relay_subscription_keeps_the_convex_link_up() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let clock = &household.home.state.system;
    household.home.state.health.set_relay(true);
    assert_eq!(status_of(&household, "convexLink").await, "up");

    clock.advance(Duration::hours(2));
    assert_eq!(status_of(&household, "convexLink").await, "up");
    nemu_home::system::tick(&household.home.state).await;

    household.home.state.health.set_relay(false);
    clock.advance(Duration::minutes(5));
    assert_eq!(status_of(&household, "convexLink").await, "degraded");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_health_probe_reports_convex_and_internet_reachability_from_the_same_signal() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let clock = &household.home.state.system;
    let reachable = Arc::new(AtomicBool::new(true));
    let sessions = sessions_with(&household, &reachable);
    let reachability = |body: Value| (body["convex"].clone(), body["internet"].clone());
    assert_eq!(
        reachability(probe(&household).await),
        (json!(false), json!(false))
    );

    sessions.token().await.unwrap();
    assert_eq!(
        reachability(probe(&household).await),
        (json!(true), json!(true))
    );

    clock.advance(Duration::minutes(5));
    assert_eq!(
        reachability(probe(&household).await),
        (json!(false), json!(false))
    );
}
