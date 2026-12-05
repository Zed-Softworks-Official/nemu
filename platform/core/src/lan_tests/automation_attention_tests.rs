//! NEM-422: the attention summary tells each Membership what needs
//! attention: the latest failed or skipped run of each Automation, and
//! Automations with a needs-attention reason. Owners also learn that
//! schedules are paused while the clock isn't trustworthy.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use chrono::{DateTime, Duration, SubsecRound, Utc};
use serde_json::{Value, json};

use super::fixture::{Client, Home, body_of};
use super::system_status_tests::{Household, household};
use super::time_trigger_tests::ClockUpdater;
use nemu_home::automations::AutomationEngine;
use nemu_home::automations::engine::ManualClock;
use nemu_home::devices::{Device, DeviceType, Protocol};
use nemu_home::events::DeviceEvent;
use nemu_home::test_support::RecordingPublisher;
use nemu_home::updater_control::ClockSync;

/// A Household whose Automation engine runs on a clock the test moves and
/// whose Commands a [`RecordingPublisher`] takes.
struct Attention {
    home: Home,
    owner: Client,
    member: Client,
    clock: Arc<ManualClock>,
    events: tokio::sync::broadcast::Receiver<DeviceEvent>,
}

async fn attention() -> Attention {
    let Household {
        mut home,
        owner,
        member,
        ..
    } = household().await;
    let clock = Arc::new(ManualClock::new(Utc::now().trunc_subsecs(6)));
    home.state.commands = Arc::new(RecordingPublisher::default());
    home.state.automations = Arc::new(AutomationEngine::new(clock.clone()));
    let home = home.rebuilt();
    nemu_home::automations::engine::start(&home.state).await;
    let events = home.state.events.subscribe();
    Attention {
        home,
        owner,
        member,
        clock,
        events,
    }
}

impl Attention {
    async fn summary(&self, client: &Client) -> Value {
        let reply = self
            .home
            .ask(client, json!({ "type": "getAutomationAttention" }))
            .await;
        body_of(reply, "automationAttention")["items"].clone()
    }

    /// A Device that joined the Home and reported `state`.
    async fn device(
        &self,
        external_id: &str,
        name: &str,
        kind: DeviceType,
        state: Value,
    ) -> Device {
        let device = self
            .home
            .state
            .registry
            .upsert_from_join(
                &self.home.state,
                Protocol::Zigbee,
                external_id,
                name,
                Some(kind),
                None,
            )
            .await
            .unwrap();
        self.home.state.state_cache.set_online(device.id, true);
        self.report(&device, state).await;
        device
    }

    async fn report(&self, device: &Device, state: Value) {
        nemu_home::devices::record_state(&self.home.state, device, state, false).await;
        self.home.state.automations.tick(&self.home.state).await;
    }

    async fn automation(
        &self,
        name: &str,
        triggers: Value,
        conditions: Value,
        light: &Device,
    ) -> String {
        let reply = self
            .home
            .ask(
                &self.owner,
                json!({ "type": "createAutomation", "automation": {
                    "name": name,
                    "enabled": true,
                    "triggers": triggers,
                    "conditions": conditions,
                    "actions": [{ "deviceId": light.id, "payload": { "state": "ON" } }],
                }}),
            )
            .await;
        body_of(reply, "automation")["automation"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    /// The Member runs the Automation now; returns the run.
    async fn run_now(&self, automation_id: &str) -> Value {
        let reply = self
            .home
            .ask(
                &self.member,
                json!({ "type": "runAutomationNow", "automationId": automation_id }),
            )
            .await;
        body_of(reply, "automationRun")["run"].clone()
    }

    /// Waits for the run's `automationRunFinished` push.
    async fn finished(&mut self, run: &Value) {
        let run_id = run["id"].as_str().unwrap().to_owned();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                if let DeviceEvent::AutomationRunFinished { run_id: id, .. } =
                    self.events.recv().await.unwrap()
                    && id.to_string() == run_id
                {
                    return;
                }
            }
        })
        .await
        .expect("the run finishes");
    }

    fn now(&self) -> DateTime<Utc> {
        self.home.state.automations.now()
    }

    fn trust(&self, synchronized: bool) {
        let sync = if synchronized {
            ClockSync::Synchronized
        } else {
            ClockSync::NotSynchronized
        };
        self.home
            .state
            .trustworthy_time
            .check_at(&ClockUpdater(sync), self.now());
    }
}

fn instant(at: DateTime<Utc>) -> Value {
    json!(at.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true))
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_membership_sees_failed_and_skipped_runs_and_automations_needing_attention() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut home = attention().await;
    home.trust(true);
    let door = home
        .device(
            "0xa422000000000001",
            "Door",
            DeviceType::Contact,
            json!({ "contact": true }),
        )
        .await;
    let lamp = home
        .device(
            "0xa422000000000002",
            "Lamp",
            DeviceType::Light,
            json!({ "state": "ON" }),
        )
        .await;
    let porch = home
        .device(
            "0xa422000000000003",
            "Porch",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let door_opens = json!([{
        "kind": "state", "deviceId": door.id, "field": "contact",
        "match": { "kind": "equals", "value": false },
    }]);
    let lamp_off = json!([{
        "kind": "state", "deviceId": lamp.id, "field": "state",
        "match": { "kind": "equals", "value": "OFF" },
    }]);
    assert_eq!(home.summary(&home.member).await, json!([]));

    // Hall light fails, then skips because its condition doesn't hold: an
    // unmet condition is the Automation working, so the failure still shows.
    let hall = home
        .automation("Hall light", door_opens.clone(), lamp_off, &lamp)
        .await;
    let failed = home.run_now(&hall).await;
    nemu_home::commands::fail_device_command(
        &home.home.state,
        lamp.id,
        failed["actions"][0]["commandId"].as_str().unwrap(),
    )
    .await;
    home.finished(&failed).await;
    let failed_at = home.now();
    home.clock.advance(Duration::minutes(1));
    home.report(&door, json!({ "contact": false })).await;
    let runs = home
        .home
        .ask(
            &home.member,
            json!({ "type": "listAutomationRuns", "automationId": hall }),
        )
        .await;
    let newest = &body_of(runs, "automationRuns")["runs"][0];
    assert_eq!(newest["skipReason"], "conditionNotMet", "{newest}");

    // Porch light's Device is removed: it needs attention, and its run is
    // skipped.
    let porch_light = home
        .automation("Porch light", door_opens.clone(), json!([]), &porch)
        .await;
    home.home
        .state
        .registry
        .mark_left(&home.home.state, Protocol::Zigbee, &porch.external_id)
        .await
        .unwrap();
    home.clock.advance(Duration::minutes(1));
    let skipped = home.run_now(&porch_light).await;
    assert_eq!(skipped["skipReason"], "deviceRemoved", "{skipped}");

    let expected = json!([
        {
            "kind": "runSkipped",
            "automationId": porch_light,
            "automationName": "Porch light",
            "runId": skipped["id"],
            "at": skipped["dueAt"],
            "skipReason": "deviceRemoved",
        },
        {
            "kind": "runFailed",
            "automationId": hall,
            "automationName": "Hall light",
            "runId": failed["id"],
            "at": instant(failed_at),
            "outcome": "failed",
        },
        {
            "kind": "needsAttention",
            "automationId": porch_light,
            "automationName": "Porch light",
            "needsAttention": {
                "reason": "deviceRemoved",
                "devices": [{ "deviceId": porch.id, "deviceName": "Porch" }],
            },
        },
    ]);
    // The clock is trustworthy, so the Owner sees the same.
    assert_eq!(home.summary(&home.member).await, expected);
    assert_eq!(home.summary(&home.owner).await, expected);

    // A later run that succeeds clears the failure.
    let succeeded = home.run_now(&hall).await;
    home.report(&lamp, json!({ "state": "ON" })).await;
    home.finished(&succeeded).await;
    let kinds: Vec<Value> = home
        .summary(&home.member)
        .await
        .as_array()
        .unwrap()
        .iter()
        .map(|item| json!([item["kind"], item["automationName"]]))
        .collect();
    assert_eq!(
        kinds,
        vec![
            json!(["runSkipped", "Porch light"]),
            json!(["needsAttention", "Porch light"]),
        ]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_owners_see_that_schedules_are_paused_and_since_when() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = attention().await;
    let lamp = home
        .device(
            "0xa422000000000004",
            "Lamp",
            DeviceType::Light,
            json!({ "state": "OFF" }),
        )
        .await;
    let hall = home
        .automation(
            "Hall light",
            json!([{
                "kind": "state", "deviceId": lamp.id, "field": "state",
                "match": { "kind": "equals", "value": "ON" },
            }]),
            json!([]),
            &lamp,
        )
        .await;
    home.home
        .state
        .registry
        .mark_left(&home.home.state, Protocol::Zigbee, &lamp.external_id)
        .await
        .unwrap();

    // Untrustworthy since Core started: Core doesn't know since when.
    let owner = home.summary(&home.owner).await;
    assert_eq!(
        owner[0],
        json!({ "kind": "schedulesPaused", "since": null }),
        "{owner}"
    );
    assert_eq!(owner[1]["automationId"], hall.as_str(), "{owner}");
    assert_eq!(owner.as_array().unwrap().len(), 2, "{owner}");
    let member = home.summary(&home.member).await;
    assert_eq!(member, json!([owner[1]]));

    home.trust(true);
    assert_eq!(home.summary(&home.owner).await, member);

    home.clock.advance(Duration::minutes(5));
    let stopped = home.now();
    home.trust(false);
    assert_eq!(
        home.summary(&home.owner).await[0],
        json!({ "kind": "schedulesPaused", "since": instant(stopped) })
    );
    assert_eq!(home.summary(&home.member).await, member);
}
