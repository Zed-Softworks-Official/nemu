//! NEM-419: Automations run on State triggers, their conditions are
//! enforced, and chains of Automations stop at the depth and rate caps.
//!
//! State reaches the engine the way adapter traffic arrives, through
//! `devices::record_state` (and the Capability service for metered
//! readings). The engine reads an injected clock that each test moves.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use chrono::{DateTime, Duration, SubsecRound, TimeZone, Utc};
use serde_json::{Value, json};

use super::fixture::{Client, Home, body_of};
use super::system_status_tests::{Household, household};
use super::time_trigger_tests::ClockUpdater;
use nemu_home::automations::AutomationEngine;
use nemu_home::automations::engine::ManualClock;
use nemu_home::devices::{Device, DeviceType, Protocol};
use nemu_home::test_support::RecordingPublisher;
use nemu_home::updater_control::ClockSync;

/// A Household whose Commands a [`RecordingPublisher`] takes, with its
/// Automation engine started on a clock the test moves.
struct Engine {
    home: Home,
    host: Arc<nemu_home::test_support::FakeHost>,
    owner: Client,
    publisher: Arc<RecordingPublisher>,
    clock: Arc<ManualClock>,
}

async fn engine() -> Engine {
    let Household {
        mut home,
        host,
        owner,
        ..
    } = household().await;
    let publisher = Arc::new(RecordingPublisher::default());
    let clock = Arc::new(ManualClock::new(Utc::now().trunc_subsecs(6)));
    home.state.commands = publisher.clone();
    home.state.automations = Arc::new(AutomationEngine::new(clock.clone()));
    let home = home.rebuilt();
    nemu_home::automations::engine::start(&home.state).await;
    Engine {
        home,
        host,
        owner,
        publisher,
        clock,
    }
}

impl Engine {
    /// A Device that joined the Home and reported `state`.
    async fn device(&self, external_id: &str, kind: DeviceType, state: Value) -> Device {
        let device = self
            .home
            .state
            .registry
            .upsert_from_join(
                &self.home.state,
                Protocol::Zigbee,
                external_id,
                external_id,
                Some(kind),
                None,
            )
            .await
            .unwrap();
        self.report(&device, state).await;
        device
    }

    /// The Device reports `state`, as its adapter hands it to the Home, and
    /// the engine handles what it changed.
    async fn report(&self, device: &Device, state: Value) {
        nemu_home::devices::record_state(&self.home.state, device, state, false).await;
        self.tick().await;
    }

    async fn tick(&self) {
        self.home.state.automations.tick(&self.home.state).await;
    }

    fn advance(&self, by: Duration) {
        self.clock.advance(by);
    }

    /// The fake Updater answers whether the host clock is synchronized.
    fn trust(&self, synchronized: bool) {
        let sync = if synchronized {
            ClockSync::Synchronized
        } else {
            ClockSync::NotSynchronized
        };
        self.home
            .state
            .trustworthy_time
            .check_at(&ClockUpdater(sync), self.clock_now());
    }

    fn clock_now(&self) -> DateTime<Utc> {
        self.home.state.automations.now()
    }

    /// An Automation the Owner creates: `when` its triggers, `only_if` its
    /// conditions, and turning `lamp` on.
    async fn automation(&self, when: Value, only_if: Value, lamp: &Device) -> String {
        self.automation_doing(
            when,
            only_if,
            json!([{ "deviceId": lamp.id, "payload": { "state": "ON" } }]),
        )
        .await
    }

    async fn automation_doing(&self, when: Value, only_if: Value, actions: Value) -> String {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "createAutomation", "automation": {
                    "name": "Rule",
                    "enabled": true,
                    "triggers": when,
                    "conditions": only_if,
                    "actions": actions,
                }}),
            )
            .await;
        body_of(reply, "automation")["automation"]["id"]
            .as_str()
            .expect("an Automation id")
            .to_owned()
    }

    /// The Automation's runs, newest first.
    async fn runs(&self, automation_id: &str) -> Vec<Value> {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "listAutomationRuns", "automationId": automation_id }),
            )
            .await;
        body_of(reply, "automationRuns")["runs"]
            .as_array()
            .unwrap()
            .clone()
    }

    /// The Commands sent to `device`, oldest first.
    fn sent_to(&self, device: &Device) -> Vec<Value> {
        self.publisher
            .published()
            .into_iter()
            .filter(|command| command.topic_id == device.friendly_name)
            .map(|command| command.payload)
            .collect()
    }
}

fn state_trigger(device: &Device, field: &str, matching: Value) -> Value {
    json!({ "kind": "state", "deviceId": device.id, "field": field, "match": matching })
}

fn equals(value: Value) -> Value {
    json!({ "kind": "equals", "value": value })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_equal_value_trigger_fires_once_per_transition_into_the_value() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa419000000000001",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000002",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let automation_id = engine
        .automation(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            &lamp,
        )
        .await;

    engine.report(&door, json!({ "contact": false })).await;
    engine
        .report(&door, json!({ "contact": false, "battery": 90 }))
        .await;
    engine.report(&door, json!({ "contact": false })).await;

    let runs = engine.runs(&automation_id).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["result"], "onTime", "{runs:?}");
    assert_eq!(runs[0]["startedBy"]["triggerKind"], "state", "{runs:?}");
    assert_eq!(runs[0]["chainDepth"], 1, "{runs:?}");
    assert_eq!(engine.sent_to(&lamp), vec![json!({ "state": "ON" })]);

    engine.report(&door, json!({ "contact": true })).await;
    engine.report(&door, json!({ "contact": false })).await;
    assert_eq!(engine.runs(&automation_id).await.len(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_threshold_trigger_fires_when_a_reading_crosses_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let sensor = engine
        .device(
            "0xa419000000000003",
            DeviceType::Climate,
            json!({ "temperature": 19.5 }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000004",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let below = json!({ "kind": "below", "threshold": 18.0 });
    let automation_id = engine
        .automation(
            json!([state_trigger(&sensor, "temperature", below)]),
            json!([]),
            &lamp,
        )
        .await;

    engine.report(&sensor, json!({ "temperature": 18.0 })).await;
    assert!(
        engine.runs(&automation_id).await.is_empty(),
        "18 is not below 18"
    );
    engine.report(&sensor, json!({ "temperature": 17.5 })).await;
    engine.report(&sensor, json!({ "temperature": 17.0 })).await;
    assert_eq!(engine.runs(&automation_id).await.len(), 1);

    engine.report(&sensor, json!({ "temperature": 18.5 })).await;
    engine.report(&sensor, json!({ "temperature": 16.0 })).await;
    assert_eq!(engine.runs(&automation_id).await.len(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restart_does_not_fire_a_trigger_whose_state_already_matches() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa419000000000005",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000006",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let automation_id = engine
        .automation(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            &lamp,
        )
        .await;
    engine.report(&door, json!({ "contact": false })).await;
    assert_eq!(engine.runs(&automation_id).await.len(), 1);

    let Engine {
        home,
        host,
        owner,
        publisher,
        clock,
    } = engine;
    let mut restarted = home.restarted_on(host.clone());
    restarted.state.automations = Arc::new(AutomationEngine::new(clock.clone()));
    let restarted = Engine {
        home: restarted.rebuilt(),
        host,
        owner,
        publisher,
        clock,
    };
    nemu_home::automations::engine::start(&restarted.home.state).await;

    restarted.report(&door, json!({ "contact": false })).await;
    assert_eq!(
        restarted.runs(&automation_id).await.len(),
        1,
        "no previous value"
    );
    restarted.report(&door, json!({ "contact": true })).await;
    restarted.report(&door, json!({ "contact": false })).await;
    assert_eq!(restarted.runs(&automation_id).await.len(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_hold_runs_once_the_match_has_held_and_cancels_if_it_ends_first() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa419000000000007",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000008",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let mut trigger = state_trigger(&door, "contact", equals(json!(false)));
    trigger["holdMinutes"] = json!(10);
    let automation_id = engine.automation(json!([trigger]), json!([]), &lamp).await;

    // The door opens, then closes again before ten minutes pass.
    engine.report(&door, json!({ "contact": false })).await;
    engine.advance(Duration::minutes(9));
    engine.tick().await;
    engine.report(&door, json!({ "contact": true })).await;
    engine.advance(Duration::minutes(5));
    engine.tick().await;
    assert!(engine.runs(&automation_id).await.is_empty());

    // It opens and stays open.
    engine.report(&door, json!({ "contact": false })).await;
    let opened = engine.clock_now();
    engine.advance(Duration::minutes(9));
    engine.tick().await;
    assert!(engine.runs(&automation_id).await.is_empty());
    engine.advance(Duration::minutes(1));
    engine.tick().await;
    let runs = engine.runs(&automation_id).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        runs[0]["dueAt"],
        json!(opened + Duration::minutes(10)),
        "{runs:?}"
    );
    engine.advance(Duration::minutes(30));
    engine.tick().await;
    assert_eq!(engine.runs(&automation_id).await.len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn editing_a_holding_trigger_ends_its_hold() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa419000000000020",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000021",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let mut trigger = state_trigger(&door, "contact", equals(json!(false)));
    trigger["holdMinutes"] = json!(10);
    let automation_id = engine.automation(json!([trigger]), json!([]), &lamp).await;
    let stored = engine
        .home
        .ask(
            &engine.owner,
            json!({ "type": "getAutomation", "automationId": automation_id }),
        )
        .await;
    let mut triggers = body_of(stored, "automation")["automation"]["triggers"].clone();

    // The door opens, and while it holds the Owner makes the hold 30
    // minutes; the editor keeps the trigger's id.
    engine.report(&door, json!({ "contact": false })).await;
    engine.advance(Duration::minutes(5));
    engine.tick().await;
    triggers[0]["holdMinutes"] = json!(30);
    let edited = engine
        .home
        .ask(
            &engine.owner,
            json!({ "type": "updateAutomation", "automationId": automation_id,
            "automation": {
                "name": "Rule",
                "enabled": true,
                "triggers": triggers,
                "conditions": [],
                "actions": [{ "deviceId": lamp.id, "payload": { "state": "ON" } }],
            }}),
        )
        .await;
    body_of(edited, "automation");
    engine.advance(Duration::minutes(5));
    engine.tick().await;
    assert!(
        engine.runs(&automation_id).await.is_empty(),
        "not at 10 minutes"
    );
    engine.advance(Duration::minutes(30));
    engine.tick().await;
    assert!(
        engine.runs(&automation_id).await.is_empty(),
        "the hold ended"
    );

    // The next opening starts a 30-minute hold.
    engine.report(&door, json!({ "contact": true })).await;
    engine.report(&door, json!({ "contact": false })).await;
    let opened = engine.clock_now();
    engine.advance(Duration::minutes(30));
    engine.tick().await;
    let runs = engine.runs(&automation_id).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(
        runs[0]["dueAt"],
        json!(opened + Duration::minutes(30)),
        "{runs:?}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn state_triggers_fire_while_the_clock_is_untrustworthy() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    assert!(!engine.home.state.trustworthy_time.is_trustworthy());
    let door = engine
        .device(
            "0xa419000000000009",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa41900000000000a",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let automation_id = engine
        .automation(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            &lamp,
        )
        .await;

    engine.report(&door, json!({ "contact": false })).await;

    assert_eq!(engine.runs(&automation_id).await[0]["result"], "onTime");
    assert_eq!(engine.sent_to(&lamp), vec![json!({ "state": "ON" })]);
}

/// A Household with its Home timezone and location set (London) and a
/// trustworthy clock, a door whose opening triggers, and a lamp it turns on.
async fn in_london() -> (Engine, Device, Device) {
    let engine = engine().await;
    engine.trust(true);
    for request in [
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
        json!({ "type": "setHomeLocation", "latitude": 51.51, "longitude": -0.13 }),
    ] {
        engine.home.ask(&engine.owner, request).await;
    }
    let door = engine
        .device(
            "0xa41900000000000b",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa41900000000000c",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    (engine, door, lamp)
}

/// 12 June 2030, a Wednesday, at `hour:minute` UTC (an hour behind London).
fn june(hour: u32, minute: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2030, 6, 12, hour, minute, 0).unwrap()
}

/// The door opens at `at`, and the newest run of the Automation.
async fn door_opens_at(
    engine: &Engine,
    door: &Device,
    automation_id: &str,
    at: DateTime<Utc>,
) -> Value {
    engine.clock.set(at);
    engine.report(door, json!({ "contact": false })).await;
    engine.report(door, json!({ "contact": true })).await;
    engine.runs(automation_id).await[0].clone()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_condition_kind_holds_or_skips_the_run() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (engine, door, lamp) = in_london().await;
    let opens = json!([state_trigger(&door, "contact", equals(json!(false)))]);
    let night = json!([{
        "kind": "timeWindow",
        "start": { "kind": "time", "time": "22:00" },
        "end": { "kind": "time", "time": "06:00" },
    }]);
    let dark = json!([{
        "kind": "timeWindow",
        "start": { "kind": "sun", "event": "sunset", "offsetMinutes": 0 },
        "end": { "kind": "sun", "event": "sunrise", "offsetMinutes": 0 },
    }]);
    let weekends = json!([{ "kind": "weekdays", "weekdays": ["sat", "sun"] }]);
    let lamp_off = json!([{
        "kind": "state", "deviceId": lamp.id, "field": "state", "match": equals(json!("OFF")),
    }]);
    let cases = [
        // 23:30 in London is inside 22:00–06:00; noon is not.
        (night.clone(), june(22, 30), "onTime"),
        (night, june(11, 0), "skipped"),
        // Sunset in London on 12 June is about 21:20 local, sunrise 04:43.
        (dark.clone(), june(23, 0), "onTime"),
        (dark.clone(), june(2, 0), "onTime"),
        (dark.clone(), june(19, 0), "skipped"),
        (dark, june(4, 0), "skipped"),
        (weekends.clone(), june(12, 0), "skipped"),
        (weekends, june(12, 0) + Duration::days(3), "onTime"),
        (lamp_off.clone(), june(12, 0), "onTime"),
    ];
    for (only_if, at, result) in cases {
        let automation_id = engine
            .automation(opens.clone(), only_if.clone(), &lamp)
            .await;
        let run = door_opens_at(&engine, &door, &automation_id, at).await;
        assert_eq!(run["result"], result, "{only_if} at {at}: {run}");
        if result == "skipped" {
            assert_eq!(
                run["skipReason"], "conditionNotMet",
                "{only_if} at {at}: {run}"
            );
        }
        engine
            .home
            .ask(
                &engine.owner,
                json!({ "type": "deleteAutomation", "automationId": automation_id }),
            )
            .await;
    }

    // The lamp is on now, so "only if the lamp is off" no longer holds.
    engine.report(&lamp, json!({ "state": "ON" })).await;
    let automation_id = engine.automation(opens, lamp_off, &lamp).await;
    let run = door_opens_at(&engine, &door, &automation_id, june(12, 0)).await;
    assert_eq!(run["skipReason"], "conditionNotMet", "{run}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_time_condition_is_unavailable_while_the_clock_is_untrustworthy() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (engine, door, lamp) = in_london().await;
    let opens = json!([state_trigger(&door, "contact", equals(json!(false)))]);
    let night = json!([{
        "kind": "timeWindow",
        "start": { "kind": "time", "time": "22:00" },
        "end": { "kind": "time", "time": "06:00" },
    }]);
    let weekdays = json!([{ "kind": "weekdays", "weekdays": ["wed"] }]);
    let at_night = engine.automation(opens.clone(), night, &lamp).await;
    let on_wednesdays = engine.automation(opens.clone(), weekdays, &lamp).await;
    let always = engine.automation(opens, json!([]), &lamp).await;

    engine.trust(false);
    for automation_id in [&at_night, &on_wednesdays] {
        let run = door_opens_at(&engine, &door, automation_id, june(22, 30)).await;
        assert_eq!(run["result"], "skipped", "{run}");
        assert_eq!(run["skipReason"], "conditionUnavailable", "{run}");
    }
    // A State trigger without a time condition keeps running.
    assert_eq!(engine.runs(&always).await[0]["result"], "onTime");

    engine.trust(true);
    for automation_id in [&at_night, &on_wednesdays] {
        let run = door_opens_at(&engine, &door, automation_id, june(22, 35)).await;
        assert_eq!(run["result"], "onTime", "{run}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_condition_on_an_unavailable_device_or_field_skips_the_run() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (engine, door, lamp) = in_london().await;
    let sensor = engine
        .device(
            "0xa41900000000000d",
            DeviceType::Climate,
            json!({ "temperature": 21.0 }),
        )
        .await;
    let opens = json!([state_trigger(&door, "contact", equals(json!(false)))]);
    let warm = json!([{
        "kind": "state", "deviceId": sensor.id, "field": "temperature",
        "match": { "kind": "above", "threshold": 20.0 },
    }]);
    let automation_id = engine.automation(opens, warm, &lamp).await;
    assert_eq!(
        door_opens_at(&engine, &door, &automation_id, june(12, 0)).await["result"],
        "onTime"
    );

    engine.home.state.state_cache.set_online(sensor.id, false);
    let run = door_opens_at(&engine, &door, &automation_id, june(12, 5)).await;
    assert_eq!(run["result"], "skipped", "{run}");
    assert_eq!(run["skipReason"], "conditionUnavailable", "{run}");

    // Back online, but its report has no temperature.
    engine.report(&sensor, json!({ "humidity": 40 })).await;
    let run = door_opens_at(&engine, &door, &automation_id, june(12, 10)).await;
    assert_eq!(run["skipReason"], "conditionUnavailable", "{run}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn one_automation_s_actions_trigger_another() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa41900000000000e",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let porch = engine
        .device(
            "0xa41900000000000f",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let path = engine
        .device(
            "0xa419000000000010",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let first = engine
        .automation(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            &porch,
        )
        .await;
    let second = engine
        .automation(
            json!([state_trigger(&porch, "state", equals(json!("ON")))]),
            json!([]),
            &path,
        )
        .await;

    engine.report(&door, json!({ "contact": false })).await;
    // The porch light carries out the first Automation's Command.
    engine.report(&porch, json!({ "state": "ON" })).await;

    assert_eq!(engine.runs(&first).await[0]["chainDepth"], 1);
    let runs = engine.runs(&second).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert_eq!(runs[0]["chainDepth"], 2, "{runs:?}");
    assert_eq!(engine.sent_to(&path), vec![json!({ "state": "ON" })]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_loop_between_automations_stops_at_the_chain_depth_cap() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let lamp = engine
        .device(
            "0xa419000000000011",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let turns_off = engine
        .automation_doing(
            json!([state_trigger(&lamp, "state", equals(json!("ON")))]),
            json!([]),
            json!([{ "deviceId": lamp.id, "payload": { "state": "OFF" } }]),
        )
        .await;
    let turns_on = engine
        .automation(
            json!([state_trigger(&lamp, "state", equals(json!("OFF")))]),
            json!([]),
            &lamp,
        )
        .await;

    // Someone turns the lamp on; then it carries out each Command it gets.
    let mut state = "ON";
    for _ in 0..6 {
        engine.advance(Duration::seconds(1));
        engine.report(&lamp, json!({ "state": state })).await;
        state = if state == "ON" { "OFF" } else { "ON" };
    }

    assert_eq!(engine.sent_to(&lamp).len(), 5, "depths 1 to 5 ran");
    let stopped = &engine.runs(&turns_on).await[0];
    assert_eq!(stopped["result"], "skipped", "{stopped}");
    assert_eq!(stopped["skipReason"], "chainDepthCap", "{stopped}");
    assert_eq!(stopped["chainDepth"], 6, "{stopped}");
    let depths: Vec<Value> = engine
        .runs(&turns_off)
        .await
        .iter()
        .map(|run| run["chainDepth"].clone())
        .collect();
    assert_eq!(depths, vec![json!(5), json!(3), json!(1)]);
}

/// ADR-0047: a chain a schedule starts stops at five runs too, the
/// schedule's own run counting as the first.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_loop_a_schedule_starts_stops_at_the_chain_depth_cap() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (engine, _door, lamp) = in_london().await;
    engine.clock.set(june(6, 59));
    engine.trust(true);
    let morning = engine
        .automation(
            json!([{ "kind": "time", "time": "08:00",
                "weekdays": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }]),
            json!([]),
            &lamp,
        )
        .await;
    engine
        .automation_doing(
            json!([state_trigger(&lamp, "state", equals(json!("ON")))]),
            json!([]),
            json!([{ "deviceId": lamp.id, "payload": { "state": "OFF" } }]),
        )
        .await;
    let turns_on = engine
        .automation(
            json!([state_trigger(&lamp, "state", equals(json!("OFF")))]),
            json!([]),
            &lamp,
        )
        .await;

    engine.tick().await;

    // 08:00 in London: the schedule turns the lamp on, and the lamp
    // carries out each Command it gets.
    engine.clock.set(june(7, 0));
    engine.tick().await;
    assert_eq!(engine.runs(&morning).await[0]["chainDepth"], 1);
    let mut state = "ON";
    for _ in 0..5 {
        engine.advance(Duration::seconds(1));
        engine.report(&lamp, json!({ "state": state })).await;
        state = if state == "ON" { "OFF" } else { "ON" };
    }

    assert_eq!(engine.sent_to(&lamp).len(), 5, "depths 1 to 5 ran");
    let newest = &engine.runs(&turns_on).await[0];
    assert_eq!(newest["chainDepth"], 5, "{newest}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn more_than_ten_runs_a_minute_are_skipped_by_the_rate_cap() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let door = engine
        .device(
            "0xa419000000000012",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000013",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let automation_id = engine
        .automation(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            &lamp,
        )
        .await;

    for _ in 0..11 {
        engine.report(&door, json!({ "contact": false })).await;
        engine.report(&door, json!({ "contact": true })).await;
        engine.advance(Duration::seconds(5));
    }
    let runs = engine.runs(&automation_id).await;
    assert_eq!(runs[0]["result"], "skipped", "{:?}", runs[0]);
    assert_eq!(runs[0]["skipReason"], "rateCap", "{:?}", runs[0]);
    assert_eq!(engine.sent_to(&lamp).len(), 10);

    // A minute after the first run, there is room again.
    engine.advance(Duration::seconds(5));
    engine.report(&door, json!({ "contact": false })).await;
    assert_eq!(engine.runs(&automation_id).await[0]["result"], "onTime");
    assert_eq!(engine.sent_to(&lamp).len(), 11);
}

/// A strip's outlet `2` reporting `watts` through the Capability service, as
/// a metered adapter does.
async fn outlet_power(engine: &Engine, strip: &Device, watts: i64) {
    let device = json!({ "protocol": "zigbee", "externalId": strip.external_id });
    let identity = json!({
        "device": device,
        "componentPath": ["2"],
        "kind": "power",
        "physicalScope": { "kind": "component", "componentId": "2" },
    });
    let manifest = serde_json::from_value(json!({
        "schemaVersion": 1,
        "supportedObservationEnvelopeVersions": [],
        "device": device,
        "capabilities": [{
            "identity": identity,
            "unit": "W",
            "directionality": "bidirectional",
            "constraintRevisions": [{
                "revisionId": "test-power",
                "declaredAt": "2026-01-01T00:00:00Z",
                "effectiveAt": "2026-01-01T00:00:00Z",
                "scale": 0,
                "bounds": { "minimum": -100000, "maximum": 100000 },
                "resolution": 1,
                "freshnessMs": 600000,
                "historyAdmission": { "maximumObservations": 60, "intervalMs": 60000 },
            }],
        }],
    }))
    .unwrap();
    let report = serde_json::from_value(json!({
        "timeTrust": "trustworthy",
        "observations": [{
            "identity": identity,
            "reading": { "status": "value", "value": { "value": watts, "scale": 0, "constraintRevisionId": "test-power" } },
        }],
    }))
    .unwrap();
    engine
        .home
        .state
        .capabilities
        .admit_adapter(manifest, report, Utc::now())
        .await
        .unwrap();
    engine.tick().await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_metered_outlet_s_reading_crosses_a_threshold() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let strip = engine
        .device(
            "0xa419000000000014",
            DeviceType::Strip,
            json!({ "outlets": [{ "id": "2", "state": "ON" }] }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000015",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    outlet_power(&engine, &strip, 20).await;
    let above = json!({ "kind": "above", "threshold": 100.0 });
    let automation_id = engine
        .automation(
            json!([state_trigger(&strip, "power_2", above)]),
            json!([]),
            &lamp,
        )
        .await;

    outlet_power(&engine, &strip, 150).await;
    outlet_power(&engine, &strip, 160).await;

    assert_eq!(engine.runs(&automation_id).await.len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn readings_look_up_state_triggers_in_memory_until_an_automation_changes() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let strip = engine
        .device(
            "0xa419000000000018",
            DeviceType::Strip,
            json!({ "outlets": [{ "id": "2", "state": "ON" }] }),
        )
        .await;
    let lamp = engine
        .device(
            "0xa419000000000019",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    outlet_power(&engine, &strip, 20).await;
    let outlet_off = state_trigger(&strip, "outlet_2", equals(json!("OFF")));
    let automation_id = engine
        .automation(json!([outlet_off]), json!([]), &lamp)
        .await;
    engine
        .report(
            &strip,
            json!({ "outlets": [{ "id": "2", "state": "OFF" }] }),
        )
        .await;
    assert_eq!(engine.runs(&automation_id).await.len(), 1);
    let loads = engine.home.state.automations.state_trigger_loads().await;

    // Metered readings of a field no trigger watches, and the watched
    // field going back and forth, read nothing more from the database.
    for watts in [30, 40, 150, 160] {
        outlet_power(&engine, &strip, watts).await;
    }
    engine
        .report(&strip, json!({ "outlets": [{ "id": "2", "state": "ON" }] }))
        .await;
    engine
        .report(
            &strip,
            json!({ "outlets": [{ "id": "2", "state": "OFF" }] }),
        )
        .await;
    assert_eq!(engine.runs(&automation_id).await.len(), 2);
    assert_eq!(
        engine.home.state.automations.state_trigger_loads().await,
        loads
    );

    // Editing the Automation to watch the power reading moves the trigger.
    let above = json!({ "kind": "above", "threshold": 100.0 });
    let edited = engine
        .home
        .ask(
            &engine.owner,
            json!({ "type": "updateAutomation", "automationId": automation_id,
            "automation": {
                "name": "Rule",
                "enabled": true,
                "triggers": [state_trigger(&strip, "power_2", above)],
                "conditions": [],
                "actions": [{ "deviceId": lamp.id, "payload": { "state": "ON" } }],
            }}),
        )
        .await;
    body_of(edited, "automation");
    engine
        .report(&strip, json!({ "outlets": [{ "id": "2", "state": "ON" }] }))
        .await;
    engine
        .report(
            &strip,
            json!({ "outlets": [{ "id": "2", "state": "OFF" }] }),
        )
        .await;
    assert_eq!(
        engine.runs(&automation_id).await.len(),
        2,
        "the outlet no longer triggers it"
    );
    // The Capability service drops an exact replay, so new values.
    outlet_power(&engine, &strip, 25).await;
    outlet_power(&engine, &strip, 155).await;
    assert_eq!(engine.runs(&automation_id).await.len(), 3);
    assert_eq!(
        engine.home.state.automations.state_trigger_loads().await,
        loads + 1
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_outlet_action_sends_the_strip_its_outlet_command() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let engine = engine().await;
    let strip = engine
        .device(
            "0xa419000000000016",
            DeviceType::Strip,
            json!({ "outlets": [{ "id": "2", "state": "OFF" }] }),
        )
        .await;
    let door = engine
        .device(
            "0xa419000000000017",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let automation_id = engine
        .automation_doing(
            json!([state_trigger(&door, "contact", equals(json!(false)))]),
            json!([]),
            json!([{ "deviceId": strip.id, "payload": { "outlet_2": "ON" } }]),
        )
        .await;

    engine
        .home
        .ask(
            &engine.owner,
            json!({ "type": "runAutomationNow", "automationId": automation_id }),
        )
        .await;

    assert_eq!(
        engine.sent_to(&strip),
        vec![json!({ "outlet": "2", "state": "ON" })]
    );
}
