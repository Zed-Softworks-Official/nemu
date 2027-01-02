use std::sync::Arc;
use std::time::Duration as StdDuration;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use nemu_home::test_support::{FakeHost, HostScript};
use nemu_home::updater_control::{
    ClockSync, ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
    ZigbeeCoordinator,
};
use nemu_system::{Celsius, CpuTimes, FilesystemUsage, HostModel, Memory};
use serde_json::{Value, json};

use super::fake_convex::FakeConvex;
use super::fixture::{CONTROLLER_ID, Client, Home, body_of, identity_body, pair};
use super::home_backup_tests::with_archiver;
use super::service_restart_tests::FakeRestarter;
use nemu_home::relay_crypto::envelope::{RequestHeader, open_response, seal_request};
use nemu_relay::handler::{INITIAL_IDENTITY_EPOCH, RequestPath, handle_sealed_request};

pub(super) const GIB: u64 = 1024 * 1024 * 1024;

pub(super) fn healthy_host() -> HostScript {
    HostScript {
        memory: Some(Memory {
            used_bytes: 2 * GIB,
            total_bytes: 8 * GIB,
        }),
        host_uptime: Some(StdDuration::from_secs(3_600)),
        core_uptime: Some(StdDuration::from_secs(600)),
        model: Some(HostModel::Model("Raspberry Pi 5 Model B Rev 1.0".into())),
        temperature: Some(Celsius(48.5)),
        cpu: Some(CpuTimes {
            idle_ticks: 1_000,
            total_ticks: 2_000,
        }),
        disk: Some(FilesystemUsage {
            total_bytes: 1_000 * GIB,
            used_bytes: 100 * GIB,
            free_bytes: 900 * GIB,
        }),
        boot_id: None,
    }
}

pub(super) struct Household {
    pub(super) home: Home,
    pub(super) host: Arc<FakeHost>,
    pub(super) owner: Client,
    pub(super) member: Client,
}

pub(super) async fn household() -> Household {
    let host = Arc::new(FakeHost::new(healthy_host()));
    let home = Home::uncached_on_host(host.clone()).await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let owner = pair(&home, 81, identity_body("owner-1", "owner@example.com")).await;
    let member = pair(&home, 82, identity_body("member-1", "member@example.com")).await;
    Household {
        home,
        host,
        owner,
        member,
    }
}

impl Household {
    pub(super) async fn status(&self) -> Value {
        status_with(&self.home, &self.owner).await
    }

    pub(super) fn script(&self, change: impl FnOnce(&mut HostScript)) {
        self.host.update(change);
    }

    pub(super) async fn sample(&self) {
        nemu_home::system::tick(&self.home.state).await;
    }

    pub(super) async fn run_cpu(&self, busy_percent: u64, for_how_long: Duration) {
        self.add_cpu_ticks(100, 100 - busy_percent, for_how_long);
        self.sample().await;
    }

    pub(super) fn add_cpu_ticks(&self, total: u64, idle: u64, for_how_long: Duration) {
        self.script(|script| {
            let cpu = script.cpu.as_mut().unwrap();
            cpu.total_ticks += total;
            cpu.idle_ticks += idle;
        });
        self.home.state.system.advance(for_how_long);
    }
}

pub(super) async fn status_with(home: &Home, client: &Client) -> Value {
    body_of(
        home.ask(client, json!({ "type": "getSystemStatus" })).await,
        "systemStatus",
    )
}

fn reading(value: Value, unit: &str, level: &str) -> Value {
    json!({ "value": value, "unit": unit, "level": level })
}

fn without_database_sizes(mut body: Value) -> Value {
    for live in ["databaseSize", "historyUsage"] {
        assert!(body["storage"][live]["value"].is_u64(), "{live}: {body}");
        body["storage"][live]["value"] = Value::Null;
    }
    body
}

pub(super) fn service<'a>(body: &'a Value, service: &str) -> &'a Value {
    body["services"]
        .as_array()
        .unwrap()
        .iter()
        .find(|report| report["service"] == service)
        .unwrap()
}

pub(super) fn since(body: &Value, name: &str) -> DateTime<Utc> {
    service(body, name)["since"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_get_the_same_system_status() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.home.state.health.set_mqtt(true);
    household.sample().await;
    household.run_cpu(25, Duration::seconds(15)).await;

    let owner = household.status().await;
    let member = status_with(&household.home, &household.member).await;

    assert_eq!(
        without_database_sizes(owner.clone()),
        without_database_sizes(member)
    );
    assert_eq!(
        owner["identity"],
        json!({
            "platformVersion": null,
            "osVersion": null,
            "releaseChannel": null,
            "coreUptime": reading(json!(600), "seconds", "ok"),
            "hostUptime": reading(json!(3_600), "seconds", "ok"),
            "controllerId": CONTROLLER_ID,
            "hardware": { "kind": "model", "name": "Raspberry Pi 5 Model B Rev 1.0" },
        })
    );
    assert_eq!(
        owner["host"],
        json!({
            "cpu": reading(json!(25.0), "percent", "ok"),
            "cpuTemperature": reading(json!(48.5), "celsius", "ok"),
            "memoryUsed": reading(json!(2 * GIB), "bytes", "ok"),
            "memoryTotal": reading(json!(8 * GIB), "bytes", "ok"),
        })
    );
    let storage = &owner["storage"];
    assert_eq!(
        storage["diskTotal"],
        reading(json!(1_000 * GIB), "bytes", "ok")
    );
    assert_eq!(
        storage["diskUsed"],
        reading(json!(100 * GIB), "bytes", "ok")
    );
    assert_eq!(
        storage["diskFree"],
        reading(json!(900 * GIB), "bytes", "ok")
    );
    assert_eq!(
        storage["freeSpaceFloor"],
        reading(json!(150 * GIB), "bytes", "ok")
    );
    for measured in ["databaseSize", "historyUsage", "historyBudget"] {
        assert!(storage[measured]["value"].is_u64(), "{measured}: {storage}");
        assert_eq!(storage[measured]["unit"], "bytes");
        assert_eq!(storage[measured]["level"], "ok");
    }
    let services: Vec<(&str, &str, &str)> = owner["services"]
        .as_array()
        .unwrap()
        .iter()
        .map(|report| {
            (
                report["service"].as_str().unwrap(),
                report["status"].as_str().unwrap(),
                report["level"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        services,
        [
            ("core", "up", "ok"),
            ("postgresql", "up", "ok"),
            ("mqttBroker", "up", "ok"),
            ("zigbee", "down", "critical"),
            ("matter", "down", "critical"),
            ("updater", "down", "critical"),
            ("logReader", "down", "critical"),
            ("archiver", "down", "critical"),
            ("restarter", "down", "critical"),
        ]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn cpu_temperature_levels_change_at_70_and_80_degrees() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    for (celsius, level) in [
        (69.9, "ok"),
        (70.0, "warning"),
        (79.9, "warning"),
        (80.0, "critical"),
    ] {
        household.script(|script| script.temperature = Some(Celsius(celsius)));
        assert_eq!(
            household.status().await["host"]["cpuTemperature"],
            reading(json!(celsius), "celsius", level),
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn memory_levels_change_at_85_and_95_percent() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let total = 100 * GIB;
    for (used, level) in [
        (85 * GIB - 1, "ok"),
        (85 * GIB, "warning"),
        (95 * GIB - 1, "warning"),
        (95 * GIB, "critical"),
    ] {
        household.script(|script| {
            script.memory = Some(Memory {
                used_bytes: used,
                total_bytes: total,
            })
        });
        let host = &household.status().await["host"];
        assert_eq!(host["memoryUsed"], reading(json!(used), "bytes", level));
        assert_eq!(host["memoryTotal"], reading(json!(total), "bytes", "ok"));
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn disk_levels_change_at_85_and_95_percent_and_at_the_free_space_floor() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let total = 1_000 * GIB;
    let floor = 150 * GIB;
    for (used, free, level) in [
        (850 * GIB - 1, 400 * GIB, "ok"),
        (850 * GIB, 400 * GIB, "warning"),
        (950 * GIB - 1, 400 * GIB, "warning"),
        (950 * GIB, 400 * GIB, "critical"),
        (100 * GIB, floor + 1, "ok"),
        (100 * GIB, floor, "critical"),
    ] {
        household.script(|script| {
            script.disk = Some(FilesystemUsage {
                total_bytes: total,
                used_bytes: used,
                free_bytes: free,
            })
        });
        let storage = &household.status().await["storage"];
        assert_eq!(storage["diskUsed"], reading(json!(used), "bytes", level));
        assert_eq!(storage["diskFree"], reading(json!(free), "bytes", level));
        assert_eq!(
            storage["freeSpaceFloor"],
            reading(json!(floor), "bytes", "ok")
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn cpu_is_a_warning_only_above_90_percent_for_5_minutes() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.sample().await;
    let cpu = |body: Value| body["host"]["cpu"].clone();

    household.run_cpu(90, Duration::minutes(10)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(90.0), "percent", "ok")
    );

    household.run_cpu(95, Duration::minutes(4)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(95.0), "percent", "ok")
    );
    household.run_cpu(95, Duration::seconds(59)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(95.0), "percent", "ok")
    );
    household.run_cpu(95, Duration::seconds(1)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(95.0), "percent", "warning")
    );

    household.run_cpu(50, Duration::seconds(15)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(50.0), "percent", "ok")
    );
    household.run_cpu(95, Duration::minutes(4)).await;
    assert_eq!(
        cpu(household.status().await),
        reading(json!(95.0), "percent", "ok")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_read_between_samples_reports_the_sampled_cpu_and_keeps_it_sustained() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.sample().await;
    household.run_cpu(95, Duration::minutes(4)).await;

    household.add_cpu_ticks(10, 10, Duration::seconds(1));
    assert_eq!(
        household.status().await["host"]["cpu"],
        reading(json!(95.0), "percent", "ok")
    );

    household.add_cpu_ticks(1_000, 1, Duration::minutes(1));
    household.sample().await;
    assert_eq!(household.status().await["host"]["cpu"]["level"], "warning");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_missing_sensor_is_unavailable_never_zero() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.script(|script| *script = HostScript::default());
    household.status().await;

    let body = household.status().await;

    let unavailable = |unit| reading(Value::Null, unit, "unavailable");
    assert_eq!(body["identity"]["coreUptime"], unavailable("seconds"));
    assert_eq!(body["identity"]["hostUptime"], unavailable("seconds"));
    assert_eq!(body["identity"]["hardware"], Value::Null);
    assert_eq!(
        body["host"],
        json!({
            "cpu": unavailable("percent"),
            "cpuTemperature": unavailable("celsius"),
            "memoryUsed": unavailable("bytes"),
            "memoryTotal": unavailable("bytes"),
        })
    );
    for field in [
        "diskTotal",
        "diskUsed",
        "diskFree",
        "historyBudget",
        "freeSpaceFloor",
    ] {
        assert_eq!(body["storage"][field], unavailable("bytes"), "{field}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn history_usage_is_reported_when_the_disk_reading_fails() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.script(|script| script.disk = None);

    let storage = &household.status().await["storage"];

    assert_eq!(storage["diskTotal"]["level"], "unavailable");
    assert!(storage["historyUsage"]["value"].is_u64(), "{storage}");
    assert_eq!(storage["historyUsage"]["level"], "ok");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_service_status_change_moves_its_since() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let first = household.status().await;
    let down_since = since(&first, "zigbee");

    household.home.state.system.advance(Duration::minutes(10));
    let unchanged = household.status().await;
    assert_eq!(since(&unchanged, "zigbee"), down_since);

    household
        .home
        .state
        .health
        .set_bridge(nemu_home::devices::Protocol::Zigbee, true);
    let changed = household.status().await;
    assert_eq!(changed["services"][3]["status"], "up");
    assert!(since(&changed, "zigbee") >= down_since + Duration::minutes(10));
    assert_eq!(since(&changed, "matter"), since(&first, "matter"));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_health_sample_observes_a_service_change_without_a_system_status_read() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let down_since = since(&household.status().await, "zigbee");

    household
        .home
        .state
        .health
        .set_bridge(nemu_home::devices::Protocol::Zigbee, true);
    household.home.state.system.advance(Duration::minutes(10));
    household.sample().await;
    household.home.state.system.advance(Duration::minutes(5));

    let up_since = since(&household.status().await, "zigbee");
    assert!(up_since >= down_since + Duration::minutes(10), "{up_since}");
    assert!(
        up_since < down_since + Duration::minutes(15),
        "the change is dated by the sample, not the later read: {up_since}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_archiver_is_up_while_it_answers() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    assert_eq!(
        service(&household.status().await, "archiver")["status"],
        "down"
    );

    household.home = with_archiver(household.home).0;
    let status = household.status().await;
    let report = service(&status, "archiver");
    assert_eq!(report["status"], "up");
    assert_eq!(report["level"], "ok");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_restarter_is_up_while_it_answers() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    assert_eq!(
        service(&household.status().await, "restarter")["status"],
        "down"
    );

    household.home.state.restarter = Arc::new(FakeRestarter::default());
    household.home = household.home.rebuilt();
    let status = household.status().await;
    let report = service(&status, "restarter");
    assert_eq!(report["status"], "up");
    assert_eq!(report["level"], "ok");
}

struct CoordinatorUpdater(Option<ZigbeeCoordinator>);

impl UpdaterControl for CoordinatorUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Ok(ReleaseStatus {
            platform_version: "0.5.0".into(),
            channel: "stable".into(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            os: None,
            canary_convex_site_url: None,
        })
    }
    fn install(&self, _: Option<&str>) -> Result<(), String> {
        Err("not under test".into())
    }
    fn rollback(&self) -> Result<(), String> {
        Err("not under test".into())
    }
    fn switch_channel(&self, _: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".into())
    }
    fn maintenance_mode(&self) -> bool {
        false
    }
    fn open_link(&self, _: &str, _: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".into())
    }
    fn zigbee_coordinator(&self) -> Option<ZigbeeCoordinator> {
        self.0
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_missing_zigbee_coordinator_is_told_from_one_whose_service_is_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    assert_eq!(
        household.status().await["zigbeeCoordinator"],
        Value::Null,
        "the Updater does not answer"
    );

    for (coordinator, wire) in [
        (Some(ZigbeeCoordinator::NotFound), json!("notFound")),
        (Some(ZigbeeCoordinator::Unclear), json!("unclear")),
        (Some(ZigbeeCoordinator::Found), json!("found")),
        (None, Value::Null),
    ] {
        household.home.state.updater = Arc::new(CoordinatorUpdater(coordinator));
        household.home = household.home.rebuilt();
        let status = household.status().await;
        assert_eq!(status["zigbeeCoordinator"], wire, "{status}");
        assert_eq!(service(&status, "zigbee")["status"], "down");
    }
}

struct ClockUpdater(ClockSync);

impl UpdaterControl for ClockUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err("not under test".into())
    }
    fn install(&self, _: Option<&str>) -> Result<(), String> {
        Err("not under test".into())
    }
    fn rollback(&self) -> Result<(), String> {
        Err("not under test".into())
    }
    fn switch_channel(&self, _: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".into())
    }
    fn maintenance_mode(&self) -> bool {
        false
    }
    fn open_link(&self, _: &str, _: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".into())
    }
    fn clock_sync(&self) -> ClockSync {
        self.0
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn system_status_says_whether_the_controller_clock_is_trustworthy() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let time = &household.home.state.trustworthy_time;

    assert_eq!(household.status().await["trustworthyTime"], false);

    time.check(&ClockUpdater(ClockSync::Synchronized));
    assert_eq!(household.status().await["trustworthyTime"], true);
    let member = status_with(&household.home, &household.member).await;
    assert_eq!(member["trustworthyTime"], true);

    time.check(&ClockUpdater(ClockSync::NotSynchronized));
    assert_eq!(household.status().await["trustworthyTime"], false);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_controller_a_restore_retired_stops_calling_convex_and_says_it_was_replaced() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    assert_eq!(household.status().await["replaced"], false);
    let convex = FakeConvex::start(&household.home).await;
    convex.retire();

    nemu_relay::spawn_relay_loop(
        nemu_relay::RelayState::new(
            household.home.state.clone(),
            Some(convex.reporting_link(&household.home)),
        ),
        None,
    );

    let deadline = tokio::time::Instant::now() + StdDuration::from_secs(20);
    let status = loop {
        let status = household.status().await;
        if status["replaced"] == true {
            break status;
        }
        assert!(tokio::time::Instant::now() < deadline, "{status}");
        tokio::time::sleep(StdDuration::from_millis(50)).await;
    };
    assert_eq!(service(&status, "convexLink")["status"], "down", "{status}");
    let calls = convex.all_calls();
    tokio::time::sleep(StdDuration::from_secs(7)).await;
    assert_eq!(convex.all_calls(), calls);
    let member = status_with(&household.home, &household.member).await;
    assert_eq!(member["replaced"], true);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_replaced_controller_stays_quiet_after_core_restarts() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let convex = FakeConvex::start(&household.home).await;
    convex.retire();
    let relay_loop = |home: &Home| {
        nemu_relay::spawn_relay_loop(
            nemu_relay::RelayState::new(home.state.clone(), Some(convex.reporting_link(home))),
            None,
        )
    };
    relay_loop(&household.home);
    let deadline = tokio::time::Instant::now() + StdDuration::from_secs(20);
    while household.status().await["replaced"] != true {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(StdDuration::from_millis(50)).await;
    }

    let restarted = household.home.restarted_on(household.host.clone());
    assert_eq!(
        status_with(&restarted, &household.owner).await["replaced"],
        false
    );
    let calls = convex.all_calls();
    relay_loop(&restarted);

    let deadline = tokio::time::Instant::now() + StdDuration::from_secs(5);
    let status = loop {
        let status = status_with(&restarted, &household.owner).await;
        if status["replaced"] == true {
            break status;
        }
        assert!(tokio::time::Instant::now() < deadline, "{status}");
        tokio::time::sleep(StdDuration::from_millis(50)).await;
    };
    assert_eq!(service(&status, "convexLink")["status"], "down", "{status}");
    tokio::time::sleep(StdDuration::from_secs(2)).await;
    assert_eq!(
        convex.all_calls(),
        calls,
        "the restarted Core called Convex"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_relay_returns_the_same_system_status_as_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.sample().await;
    household.run_cpu(30, Duration::seconds(15)).await;

    let over_link = household.status().await;
    let mut over_relay = over_relay(&household.home, &household.owner).await;

    assert_eq!(over_relay["type"], "systemStatus");
    over_relay.as_object_mut().unwrap().remove("type");
    assert_eq!(
        without_database_sizes(over_relay),
        without_database_sizes(over_link)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_public_health_probe_keeps_its_fields_and_adds_cloud_reachability() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.home.state.health.set_mqtt(true);

    let (status, body) = household.home.call("GET", "/api/health").await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({
            "status": "ok",
            "mqtt": true,
            "zigbee": false,
            "matter": false,
            "db": true,
            "convex": false,
            "internet": false,
            "commissioning": false,
        })
    );
}

async fn over_relay(home: &Home, client: &Client) -> Value {
    home.ask_over_relay(client, json!({ "type": "getSystemStatus" }))
        .await
}

pub(super) async fn request_on(
    home: &Home,
    path: RequestPath,
    client: &Client,
    counter: u64,
    action: Value,
) -> Value {
    let header = RequestHeader {
        controller_id: CONTROLLER_ID.into(),
        identity_epoch: INITIAL_IDENTITY_EPOCH,
        access_client_id: client.access_client_id.clone(),
        request_id: format!("request-{counter}"),
        counter,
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
    let reply = handle_sealed_request(&home.relay(), path, &sealed)
        .await
        .expect("Core answers");
    let plaintext = open_response(&reply, &sealed, &keys, &client.pinned.signing_key).unwrap();
    serde_json::from_slice(&plaintext).unwrap()
}
