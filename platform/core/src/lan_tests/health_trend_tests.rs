//! Seam 1 (NEM-231 spec): the Health trend through Core's HTTP router and its
//! Relay handler, on a fake host and the System status clock. Core's sampler
//! is driven by calling its tick directly.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use nemu_home::devices::Protocol;
use nemu_system::{Celsius, FilesystemUsage, Memory};
use serde_json::{Value, json};

use super::local_access_tests::{Home, open_session};
use super::system_status_tests::{GIB, Household, household, relay_action};

async fn tick(home: &Home) {
    nemu_home::system::tick(&home.state).await;
}

async fn trend(home: &Home, session: &str, since: Option<DateTime<Utc>>) -> Value {
    let path = match since {
        Some(since) => format!(
            "/api/system/trend?since={}",
            since.to_rfc3339().replace('+', "%2B")
        ),
        None => "/api/system/trend".to_string(),
    };
    let (status, body) = home.call("GET", &path, Some(session), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

impl Household {
    async fn trend(&self) -> Value {
        trend(&self.home, &self.owner_session, None).await
    }

    fn now(&self) -> DateTime<Utc> {
        self.home.state.system.now()
    }

    fn advance(&self, by: Duration) {
        self.home.state.system.advance(by);
    }
}

fn at(value: &Value) -> DateTime<Utc> {
    value["at"].as_str().unwrap().parse().unwrap()
}

fn sample_times(body: &Value) -> Vec<DateTime<Utc>> {
    body["samples"].as_array().unwrap().iter().map(at).collect()
}

fn events(body: &Value) -> Vec<(String, String)> {
    body["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| {
            (
                event["service"].as_str().unwrap().to_string(),
                event["status"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(service, status)| (service.to_string(), status.to_string()))
        .collect()
}

const FIRST_SEEN: &[(&str, &str)] = &[
    ("core", "up"),
    ("postgresql", "up"),
    ("mqttBroker", "down"),
    ("zigbee", "down"),
    ("matter", "down"),
    ("wifi", "down"),
    ("updater", "down"),
    ("relayLink", "down"),
    ("convexLink", "down"),
];

/// The tick reads the clock a moment after the test does.
fn assert_close(left: DateTime<Utc>, right: DateTime<Utc>) {
    assert!(
        (left - right).abs() < Duration::seconds(1),
        "{left} vs {right}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn core_keeps_one_sample_a_minute_and_a_timeline_of_service_changes() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let first = household.now();
    tick(&household.home).await;
    for _ in 0..3 {
        household.run_cpu(40, Duration::seconds(15));
        tick(&household.home).await;
    }
    household.script(|script| {
        script.temperature = Some(Celsius(61.5));
        script.memory = Some(Memory {
            used_bytes: 3 * GIB,
            total_bytes: 8 * GIB,
        });
        script.disk = Some(FilesystemUsage {
            total_bytes: 1_000 * GIB,
            used_bytes: 120 * GIB,
            free_bytes: 880 * GIB,
        });
    });
    household.run_cpu(40, Duration::seconds(15));
    let second = household.now();
    household.home.state.health.set_mqtt(true);
    tick(&household.home).await;
    household.run_cpu(40, Duration::seconds(15));
    household
        .home
        .state
        .health
        .set_bridge(Protocol::Zigbee, true);
    tick(&household.home).await;
    let zigbee_up = household.now();

    let body = household.trend().await;

    let samples = body["samples"].as_array().unwrap();
    assert_eq!(samples.len(), 2, "{body}");
    assert_close(at(&samples[0]), first);
    assert_eq!(samples[0]["cpuPercent"], Value::Null);
    assert_eq!(samples[0]["cpuTemperatureCelsius"], json!(48.5));
    assert_eq!(samples[0]["memoryUsedBytes"], json!(2 * GIB));
    assert_eq!(samples[0]["diskUsedBytes"], json!(100 * GIB));
    assert_close(at(&samples[1]), second);
    assert_eq!(samples[1]["cpuPercent"], json!(40.0));
    assert_eq!(samples[1]["cpuTemperatureCelsius"], json!(61.5));
    assert_eq!(samples[1]["memoryUsedBytes"], json!(3 * GIB));
    assert_eq!(samples[1]["diskUsedBytes"], json!(120 * GIB));

    let mut expected = pairs(FIRST_SEEN);
    expected.extend(pairs(&[("mqttBroker", "up"), ("zigbee", "up")]));
    assert_eq!(events(&body), expected);
    let timeline = body["events"].as_array().unwrap();
    assert_close(at(&timeline[0]), first);
    let first_seen = FIRST_SEEN.len();
    assert_close(at(&timeline[first_seen]), second);
    assert_close(at(&timeline[first_seen + 1]), zigbee_up);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_missing_sensor_is_stored_as_null_never_zero() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.script(|script| *script = Default::default());
    tick(&household.home).await;

    let body = household.trend().await;

    assert_eq!(body["samples"].as_array().unwrap().len(), 1, "{body}");
    let sample = &body["samples"][0];
    for field in [
        "cpuPercent",
        "cpuTemperatureCelsius",
        "memoryUsedBytes",
        "diskUsedBytes",
    ] {
        assert_eq!(sample[field], Value::Null, "{field}: {body}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn samples_and_events_older_than_24_hours_are_dropped() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    tick(&household.home).await;
    household.advance(Duration::hours(23));
    household.home.state.health.set_mqtt(true);
    tick(&household.home).await;
    let kept = household.now();

    household.advance(Duration::hours(1) + Duration::seconds(1));
    tick(&household.home).await;
    let latest = household.now();

    let body = household.trend().await;
    let times = sample_times(&body);
    assert_eq!(times.len(), 2, "{body}");
    assert_close(times[0], kept);
    assert_close(times[1], latest);
    assert_eq!(events(&body), pairs(&[("mqttBroker", "up")]));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_health_trend_survives_restarting_the_home() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    tick(&household.home).await;
    household.advance(Duration::minutes(1));
    tick(&household.home).await;
    let before = household.trend().await;

    let restarted = household.home.restarted_on(household.host.clone());
    restarted.state.system.advance(Duration::minutes(2));
    nemu_home::system::tick(&restarted.state).await;

    let session = open_session(&restarted, &household.owner).await.unwrap();
    let after = trend(&restarted, &session, None).await;
    assert_eq!(after["samples"].as_array().unwrap().len(), 3, "{after}");
    assert_eq!(after["samples"][0], before["samples"][0]);
    assert_eq!(after["samples"][1], before["samples"][1]);
    assert_eq!(
        after["events"], before["events"],
        "no service changed, so the restart records no event"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn since_returns_only_newer_samples_and_events() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    tick(&household.home).await;
    household.advance(Duration::minutes(1));
    tick(&household.home).await;
    let seen = household.trend().await;
    let newest = at(&seen["samples"][1]);

    household.advance(Duration::minutes(1));
    household.home.state.health.set_mqtt(true);
    tick(&household.home).await;

    let newer = trend(&household.home, &household.owner_session, Some(newest)).await;
    let times = sample_times(&newer);
    assert_eq!(times.len(), 1, "{newer}");
    assert!(times[0] > newest);
    assert_eq!(events(&newer), pairs(&[("mqttBroker", "up")]));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_read_the_same_health_trend_over_lan_and_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    tick(&household.home).await;
    household.advance(Duration::minutes(1));
    household.home.state.health.set_mqtt(true);
    tick(&household.home).await;

    let for_owner = household.trend().await;
    let for_member = trend(&household.home, &household.member_session, None).await;
    let mut over_relay = relay_action(
        &household.home,
        &household.owner,
        1,
        json!({ "type": "getHealthTrend" }),
    )
    .await;
    let since = at(&for_owner["samples"][0]);
    let mut newer_over_relay = relay_action(
        &household.home,
        &household.owner,
        2,
        json!({ "type": "getHealthTrend", "since": since }),
    )
    .await;

    assert_eq!(for_owner, for_member);
    assert_eq!(over_relay["type"], "healthTrend", "{over_relay}");
    over_relay.as_object_mut().unwrap().remove("type");
    assert_eq!(over_relay, for_owner);
    newer_over_relay.as_object_mut().unwrap().remove("type");
    assert_eq!(
        newer_over_relay,
        trend(&household.home, &household.owner_session, Some(since)).await
    );
    assert_eq!(newer_over_relay["samples"].as_array().unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_home_restored_from_a_backup_starts_with_an_empty_health_trend() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    tick(&household.home).await;
    let backup = relay_action(
        &household.home,
        &household.owner,
        1,
        json!({ "type": "exportHistoryBackup" }),
    )
    .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");

    let new_hardware = Arc::new(nemu_home::test_support::FakeHost::new(
        super::system_status_tests::healthy_host(),
    ));
    let restored_on = household.home.restarted_on(new_hardware);
    nemu_home::test_support::clear_health_trend(&restored_on.state.db).await;
    let restored = relay_action(
        &restored_on,
        &household.owner,
        2,
        json!({ "type": "importHistoryBackup", "archive": backup["archive"] }),
    )
    .await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");

    let session = open_session(&restored_on, &household.owner).await.unwrap();
    let body = trend(&restored_on, &session, None).await;
    assert_eq!(body, json!({ "samples": [], "events": [] }));
}
