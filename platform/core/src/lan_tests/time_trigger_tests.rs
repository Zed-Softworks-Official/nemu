//! NEM-418: enabled Automations run at their Time triggers (`time`,
//! `oneOff`, `sun`) in the Home timezone, catch up on what they missed within
//! 15 minutes, handle each due time once across restarts, and pause while
//! the Controller clock isn't trustworthy.
//!
//! The engine reads a clock the test moves, and Trustworthy time comes from
//! a fake Updater. These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};

use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};
use nemu_home::automations::AutomationEngine;
use nemu_home::automations::engine::ManualClock;
use nemu_home::devices::{Device, DeviceType, Protocol};
use nemu_home::events::DeviceEvent;
use nemu_home::test_support::{FakeHost, RecordingPublisher};
use nemu_home::updater_control::{
    ClockSync, ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
};

/// A Household in New York whose engine reads a clock the test moves, whose
/// Commands a [`RecordingPublisher`] takes, and whose clock is trustworthy.
struct Schedules {
    home: Home,
    host: Arc<FakeHost>,
    owner: Arc<Client>,
    publisher: Arc<RecordingPublisher>,
    clock: Arc<ManualClock>,
    lamp: Device,
}

fn at(instant: &str) -> DateTime<Utc> {
    instant.parse().unwrap()
}

async fn schedules(now: &str) -> Schedules {
    schedules_in("America/New_York", now).await
}

async fn schedules_in(timezone: &str, now: &str) -> Schedules {
    let Household {
        mut home,
        host,
        owner,
        ..
    } = household().await;
    let publisher = Arc::new(RecordingPublisher::default());
    let clock = Arc::new(ManualClock::new(at(now)));
    home.state.commands = publisher.clone();
    home.state.automations = Arc::new(AutomationEngine::new(clock.clone()));
    let home = home.rebuilt();
    // Long before any test's clock, so the timezone covers every due time.
    nemu_home::home_timezone::set_at(&home.state.db, None, timezone, at("2025-01-01T00:00:00Z"))
        .await
        .unwrap();
    let lamp = home
        .state
        .registry
        .upsert_from_join(
            &home.state,
            Protocol::Zigbee,
            "0xa418000000000001",
            "Lamp",
            Some(DeviceType::Light),
            None,
        )
        .await
        .unwrap();
    home.state.state_cache.set_online(lamp.id, true);
    let schedules = Schedules {
        home,
        host,
        owner: Arc::new(owner),
        publisher,
        clock,
        lamp,
    };
    schedules.trust(true);
    schedules
}

impl Schedules {
    /// The fake Updater answers whether the host clock is synchronized.
    fn trust(&self, synchronized: bool) {
        let sync = if synchronized {
            ClockSync::Synchronized
        } else {
            ClockSync::NotSynchronized
        };
        self.home.state.trustworthy_time.check(&ClockUpdater(sync));
    }

    /// An enabled Automation with these triggers that turns the lamp on.
    async fn automation(&self, triggers: Value) -> String {
        self.automation_when(triggers, json!([])).await
    }

    /// [`Self::automation`] with these conditions.
    async fn automation_when(&self, triggers: Value, conditions: Value) -> String {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "createAutomation", "automation": {
                    "name": "Lamp on",
                    "enabled": true,
                    "triggers": triggers,
                    "conditions": conditions,
                    "actions": [{ "deviceId": self.lamp.id, "payload": { "state": "ON" } }],
                }}),
            )
            .await;
        body_of(reply, "automation")["automation"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn get(&self, automation_id: &str) -> Value {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "getAutomation", "automationId": automation_id }),
            )
            .await;
        body_of(reply, "automation")["automation"].clone()
    }

    async fn set_location(&self, latitude: f64, longitude: f64) {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "setHomeLocation", "latitude": latitude, "longitude": longitude }),
            )
            .await;
        body_of(reply, "homeLocation");
    }

    /// The same Home after Core restarts: the database stays, and the engine
    /// and the Trustworthy time flag start over, on the same test clock.
    async fn restarted(&self) -> Self {
        let mut home = self.home.restarted_on(self.host.clone());
        home.state.commands = self.publisher.clone();
        home.state.automations = Arc::new(AutomationEngine::new(self.clock.clone()));
        let restarted = Self {
            home: home.rebuilt(),
            host: self.host.clone(),
            owner: self.owner.clone(),
            publisher: self.publisher.clone(),
            clock: self.clock.clone(),
            lamp: self.lamp.clone(),
        };
        // Core loads its Devices, and the lamp reports again.
        restarted
            .home
            .state
            .registry
            .load_from_db(&restarted.home.state.db)
            .await
            .unwrap();
        restarted
            .home
            .state
            .state_cache
            .set_online(self.lamp.id, true);
        restarted.trust(true);
        restarted
    }

    /// One engine pass at `now`.
    async fn tick_at(&self, now: &str) {
        self.clock.set(at(now));
        self.home.state.automations.tick(&self.home.state).await;
    }

    /// The Automation's runs, oldest first, as `(dueAt, result, skipReason)`.
    async fn runs(&self, automation_id: &str) -> Vec<(DateTime<Utc>, String, Value)> {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "listAutomationRuns", "automationId": automation_id }),
            )
            .await;
        let mut runs: Vec<_> = body_of(reply, "automationRuns")["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|run| {
                (
                    run["dueAt"].as_str().unwrap().parse().unwrap(),
                    run["result"].as_str().unwrap().to_owned(),
                    run["skipReason"].clone(),
                )
            })
            .collect();
        runs.reverse();
        runs
    }
}

fn ran(due: &str, result: &str) -> (DateTime<Utc>, String, Value) {
    (at(due), result.to_owned(), Value::Null)
}

fn skipped(due: &str, reason: &str) -> (DateTime<Utc>, String, Value) {
    (at(due), "skipped".to_owned(), json!(reason))
}

/// An Updater that only answers the host clock's NTP synchronization.
pub(super) struct ClockUpdater(pub(super) ClockSync);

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
async fn a_weekday_trigger_runs_at_its_local_time_on_its_weekdays_only() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    // Monday 1 June 2026, 06:00 in New York (EDT, UTC−4).
    let schedules = schedules("2026-06-01T10:00:00Z").await;
    let automation_id = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon", "wed"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:00:00Z").await;

    schedules.tick_at("2026-06-01T10:59:59Z").await;
    assert_eq!(schedules.runs(&automation_id).await, vec![]);
    schedules.tick_at("2026-06-01T11:00:00Z").await;
    schedules.tick_at("2026-06-01T11:00:01Z").await;
    // Tuesday is not one of its weekdays.
    schedules.tick_at("2026-06-02T11:00:00Z").await;
    schedules.tick_at("2026-06-03T11:00:00.500Z").await;

    assert_eq!(
        schedules.runs(&automation_id).await,
        vec![
            ran("2026-06-01T11:00:00Z", "onTime"),
            ran("2026-06-03T11:00:00Z", "onTime"),
        ]
    );
    let sent = schedules.publisher.published();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].payload, json!({ "state": "ON" }));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_one_off_runs_once_then_disables_its_automation_which_keeps_its_runs() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-05T11:00:00Z").await;
    let automation_id = schedules
        .automation(json!([{ "kind": "oneOff", "date": "2026-06-05", "time": "08:00" }]))
        .await;
    schedules.tick_at("2026-06-05T11:00:00Z").await;
    let mut events = schedules.home.state.events.subscribe();

    schedules.tick_at("2026-06-05T12:00:00Z").await;
    schedules.tick_at("2026-06-05T12:00:01Z").await;
    schedules.tick_at("2026-06-06T12:00:00Z").await;

    assert_eq!(
        schedules.runs(&automation_id).await,
        vec![ran("2026-06-05T12:00:00Z", "onTime")]
    );
    let automation = schedules.get(&automation_id).await;
    assert_eq!(automation["enabled"], false, "{automation}");
    let mut changed = false;
    while let Ok(event) = events.try_recv() {
        if let DeviceEvent::AutomationChanged {
            automation_id: id, ..
        } = event
        {
            changed |= id.to_string() == automation_id;
        }
    }
    assert!(changed, "clients hear the Automation was disabled");
    let list = schedules
        .home
        .ask(&schedules.owner, json!({ "type": "listAutomations" }))
        .await;
    let listed = &body_of(list, "automations")["automations"][0];
    assert_eq!(listed["id"], automation_id.as_str(), "{listed}");
    assert_eq!(listed["lastRun"]["result"], "onTime", "{listed}");

    // Story 14: it would never run again, so turning it back on is refused
    // until it has a later time; saving it disabled still works.
    let enable = json!({ "type": "setAutomationEnabled", "automationId": automation_id,
        "enabled": true });
    let refused = schedules.home.ask(&schedules.owner, enable.clone()).await;
    assert_eq!(code(&refused), "one_off_passed", "{refused}");
    assert_eq!(schedules.get(&automation_id).await["enabled"], false);
    let stored = schedules.get(&automation_id).await;
    let mut edited = json!({
        "name": stored["name"],
        "enabled": false,
        "triggers": stored["triggers"],
        "conditions": [],
        "actions": [{ "deviceId": schedules.lamp.id, "payload": { "state": "ON" } }],
    });
    let save = |automation: &Value| {
        json!({ "type": "updateAutomation", "automationId": automation_id,
            "automation": automation })
    };
    edited["enabled"] = json!(true);
    let refused = schedules.home.ask(&schedules.owner, save(&edited)).await;
    assert_eq!(code(&refused), "one_off_passed", "{refused}");
    edited["triggers"][0]["date"] = json!("2026-06-07");
    let saved = schedules.home.ask(&schedules.owner, save(&edited)).await;
    assert_eq!(body_of(saved, "automation")["automation"]["enabled"], true);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_one_off_whose_time_has_passed_is_refused_unless_saved_disabled() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-05T13:00:00Z").await;
    let create = |enabled: bool| {
        json!({ "type": "createAutomation", "automation": {
            "name": "Lamp on",
            "enabled": enabled,
            "triggers": [{ "kind": "oneOff", "date": "2026-06-05", "time": "08:00" }],
            "conditions": [],
            "actions": [{ "deviceId": schedules.lamp.id, "payload": { "state": "ON" } }],
        }})
    };
    let refused = schedules.home.ask(&schedules.owner, create(true)).await;
    assert_eq!(code(&refused), "one_off_passed", "{refused}");
    let saved = schedules.home.ask(&schedules.owner, create(false)).await;
    assert_eq!(body_of(saved, "automation")["automation"]["enabled"], false);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_sunset_trigger_runs_offset_from_sunset_at_the_home_location() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T20:00:00Z").await;
    schedules.set_location(40.71, -74.01).await;
    let automation_id = schedules
        .automation(json!([{ "kind": "sun", "event": "sunset", "offsetMinutes": -30 }]))
        .await;
    schedules.tick_at("2026-06-01T20:00:00Z").await;

    // Sunset in New York on 1 June 2026 is about 20:23 EDT (00:23 UTC on
    // 2 June); half an hour before it is about 23:53 UTC.
    let mut minute = at("2026-06-01T23:40:00Z");
    while minute <= at("2026-06-02T00:30:00Z") {
        schedules.clock.set(minute);
        schedules
            .home
            .state
            .automations
            .tick(&schedules.home.state)
            .await;
        minute += Duration::minutes(1);
    }

    let runs = schedules.runs(&automation_id).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    let (due_at, result, _) = &runs[0];
    assert_eq!(result, "onTime");
    assert!(
        (at("2026-06-01T23:50:00Z")..=at("2026-06-01T23:56:00Z")).contains(due_at),
        "due {due_at}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_daily_trigger_keeps_its_local_time_across_both_dst_changes() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let every_day = json!(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

    // Spring forward, Sunday 8 March 2026: 02:30 doesn't happen, so it runs
    // at the first instant after it, 03:00 EDT.
    let spring = schedules("2026-03-07T05:00:00Z").await;
    let early = spring
        .automation(json!([{ "kind": "time", "time": "02:30", "weekdays": every_day }]))
        .await;
    spring.tick_at("2026-03-07T05:00:00Z").await;
    for now in [
        "2026-03-07T07:30:00Z",
        "2026-03-08T07:00:00Z",
        "2026-03-08T07:30:00Z",
        "2026-03-09T06:30:00Z",
    ] {
        spring.tick_at(now).await;
    }
    assert_eq!(
        spring.runs(&early).await,
        vec![
            ran("2026-03-07T07:30:00Z", "onTime"),
            ran("2026-03-08T07:00:00Z", "onTime"),
            ran("2026-03-09T06:30:00Z", "onTime"),
        ]
    );

    // Fall back, Sunday 1 November 2026: 01:30 happens twice and runs at
    // the first, 01:30 EDT.
    let fall = schedules("2026-10-31T04:00:00Z").await;
    let twice = fall
        .automation(json!([{ "kind": "time", "time": "01:30", "weekdays": every_day }]))
        .await;
    fall.tick_at("2026-10-31T04:00:00Z").await;
    for now in [
        "2026-10-31T05:30:00Z",
        "2026-11-01T05:30:00Z",
        "2026-11-01T06:30:00Z",
        "2026-11-02T06:30:00Z",
    ] {
        fall.tick_at(now).await;
    }
    assert_eq!(
        fall.runs(&twice).await,
        vec![
            ran("2026-10-31T05:30:00Z", "onTime"),
            ran("2026-11-01T05:30:00Z", "onTime"),
            ran("2026-11-02T06:30:00Z", "onTime"),
        ]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn after_a_restart_a_trigger_due_within_15_minutes_runs_late() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T10:50:00Z").await;
    let automation_id = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:50:00Z").await;

    // Core is down from 06:50 until 07:14.
    let restarted = schedules.restarted().await;
    restarted.tick_at("2026-06-01T11:14:00Z").await;

    assert_eq!(
        restarted.runs(&automation_id).await,
        vec![ran("2026-06-01T11:00:00Z", "late")]
    );
    assert_eq!(restarted.publisher.published().len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn after_a_restart_a_trigger_due_over_15_minutes_ago_is_skipped_as_missed() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T10:50:00Z").await;
    let automation_id = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:50:00Z").await;

    let restarted = schedules.restarted().await;
    restarted.tick_at("2026-06-01T11:15:01Z").await;

    assert_eq!(
        restarted.runs(&automation_id).await,
        vec![skipped("2026-06-01T11:00:00Z", "missed")]
    );
    assert_eq!(restarted.publisher.published().len(), 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_due_time_runs_once_across_a_restart() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T10:50:00Z").await;
    let automation_id = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:50:00Z").await;
    schedules.tick_at("2026-06-01T11:00:00Z").await;

    let restarted = schedules.restarted().await;
    restarted.tick_at("2026-06-01T11:05:00Z").await;
    let again = restarted.restarted().await;
    again.tick_at("2026-06-01T11:10:00Z").await;

    assert_eq!(
        again.runs(&automation_id).await,
        vec![ran("2026-06-01T11:00:00Z", "onTime")]
    );
    assert_eq!(again.publisher.published().len(), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn time_triggers_pause_while_the_clock_is_untrustworthy_and_catch_up_after() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T10:50:00Z").await;
    let soon = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]))
        .await;
    let earlier = schedules
        .automation(json!([{ "kind": "time", "time": "06:55", "weekdays": ["mon"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:50:00Z").await;
    let mut events = schedules.home.state.events.subscribe();

    schedules.trust(false);
    schedules.tick_at("2026-06-01T10:56:00Z").await;
    schedules.tick_at("2026-06-01T11:00:00Z").await;
    assert_eq!(schedules.runs(&soon).await, vec![]);
    assert_eq!(schedules.runs(&earlier).await, vec![]);
    assert_eq!(attention_changes(&mut events), 1, "schedules paused");

    schedules.trust(true);
    schedules.tick_at("2026-06-01T11:12:00Z").await;

    assert_eq!(attention_changes(&mut events), 1, "schedules resumed");
    assert_eq!(
        schedules.runs(&soon).await,
        vec![ran("2026-06-01T11:00:00Z", "late")]
    );
    assert_eq!(
        schedules.runs(&earlier).await,
        vec![skipped("2026-06-01T10:55:00Z", "missed")]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn one_offs_that_pass_while_the_clock_is_untrustworthy_are_caught_up_then_disabled() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-05T11:00:00Z").await;
    schedules.tick_at("2026-06-05T11:00:00Z").await;
    schedules.trust(false);
    schedules.tick_at("2026-06-05T11:01:00Z").await;
    // Saved while untrustworthy, so no pass sees them before they pass.
    let long_ago = schedules
        .automation(json!([{ "kind": "oneOff", "date": "2026-06-05", "time": "08:00" }]))
        .await;
    let just_now = schedules
        .automation(json!([{ "kind": "oneOff", "date": "2026-06-05", "time": "08:30" }]))
        .await;
    schedules.tick_at("2026-06-05T12:35:00Z").await;

    schedules.trust(true);
    schedules.tick_at("2026-06-05T12:40:00Z").await;
    schedules.tick_at("2026-06-05T12:41:00Z").await;

    assert_eq!(
        schedules.runs(&long_ago).await,
        vec![skipped("2026-06-05T12:00:00Z", "missed")]
    );
    assert_eq!(
        schedules.runs(&just_now).await,
        vec![ran("2026-06-05T12:30:00Z", "late")]
    );
    assert_eq!(schedules.get(&long_ago).await["enabled"], false);
    assert_eq!(schedules.get(&just_now).await["enabled"], false);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_one_off_that_had_passed_when_saved_never_runs_in_the_catch_up() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-05T11:00:00Z").await;
    schedules.tick_at("2026-06-05T11:00:00Z").await;
    schedules.trust(false);
    schedules.tick_at("2026-06-05T12:35:00Z").await;
    // 08:35 Home time: 08:32 had passed when saved, 08:38 hadn't.
    let both = schedules
        .automation(json!([
            { "kind": "oneOff", "date": "2026-06-05", "time": "08:32" },
            { "kind": "oneOff", "date": "2026-06-05", "time": "08:38" },
        ]))
        .await;
    schedules.tick_at("2026-06-05T12:40:00Z").await;

    schedules.trust(true);
    schedules.tick_at("2026-06-05T12:45:00Z").await;
    schedules.tick_at("2026-06-05T12:46:00Z").await;

    assert_eq!(
        schedules.runs(&both).await,
        vec![ran("2026-06-05T12:38:00Z", "late")]
    );
    assert_eq!(schedules.get(&both).await["enabled"], false);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn clearing_the_home_location_flags_sun_automations_and_skips_their_runs() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let schedules = schedules("2026-06-01T10:50:00Z").await;
    schedules.set_location(40.71, -74.01).await;
    let sun_and_time = schedules
        .automation(json!([
            { "kind": "sun", "event": "sunrise", "offsetMinutes": 0 },
            { "kind": "time", "time": "07:00", "weekdays": ["mon"] },
        ]))
        .await;
    let at_night = schedules
        .automation_when(
            json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]),
            json!([{
                "kind": "timeWindow",
                "start": { "kind": "sun", "event": "sunset", "offsetMinutes": 0 },
                "end": { "kind": "time", "time": "08:00" },
            }]),
        )
        .await;
    let plain = schedules
        .automation(json!([{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }]))
        .await;
    schedules.tick_at("2026-06-01T10:50:00Z").await;
    let mut events = schedules.home.state.events.subscribe();

    let cleared = schedules
        .home
        .ask(&schedules.owner, json!({ "type": "clearHomeLocation" }))
        .await;
    body_of(cleared, "homeLocation");

    let missing = json!({ "reason": "homeLocationMissing" });
    assert_eq!(
        schedules.get(&sun_and_time).await["needsAttention"],
        missing
    );
    assert_eq!(schedules.get(&at_night).await["needsAttention"], missing);
    assert_eq!(schedules.get(&plain).await["needsAttention"], Value::Null);
    let mut changed = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let DeviceEvent::AutomationChanged { automation_id, .. } = event {
            changed.push(automation_id.to_string());
        }
    }
    changed.sort();
    let mut expected = vec![sun_and_time.clone(), at_night.clone()];
    expected.sort();
    assert_eq!(changed, expected);

    schedules.tick_at("2026-06-01T11:00:00Z").await;
    for automation_id in [&sun_and_time, &at_night] {
        assert_eq!(
            schedules.runs(automation_id).await,
            vec![skipped("2026-06-01T11:00:00Z", "homeLocationMissing")]
        );
    }
    assert_eq!(
        schedules.runs(&plain).await,
        vec![ran("2026-06-01T11:00:00Z", "onTime")]
    );
}

/// How many `automationAttentionChanged` pushes went out since last asked.
fn attention_changes(events: &mut tokio::sync::broadcast::Receiver<DeviceEvent>) -> usize {
    let mut count = 0;
    while let Ok(event) = events.try_recv() {
        if matches!(event, DeviceEvent::AutomationAttentionChanged) {
            count += 1;
        }
    }
    count
}
