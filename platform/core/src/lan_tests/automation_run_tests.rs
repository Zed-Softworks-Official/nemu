//! NEM-417: any Membership runs an Automation now, on a Local link or over
//! the Relay, and reads its runs. The engine sends each action as a Command
//! through the single Command executor and records the run once every
//! Command has a final outcome.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use serde_json::{Value, json};
use uuid::Uuid;

use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};
use chrono::{Duration, SubsecRound, Utc};
use nemu_home::automations::AutomationEngine;
use nemu_home::automations::engine::{Clock, ManualClock};
use nemu_home::command_publisher::{CommandPublisher, PublishFuture};
use nemu_home::devices::{Device, DeviceType, Protocol};
use nemu_home::events::DeviceEvent;
use nemu_home::test_support::RecordingPublisher;
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
};
use nemu_relay::handler::RequestPath;

/// Both paths a client reaches Core on.
const PATHS: [&str; 2] = ["local link", "relay"];

fn path(home: &Home, name: &str) -> RequestPath {
    match name {
        "relay" => RequestPath::RELAY,
        _ => home.link(),
    }
}

/// A Household whose Commands a [`RecordingPublisher`] takes, and whose
/// Automation engine reads a clock the test moves.
struct Runs {
    home: Home,
    owner: Client,
    member: Client,
    publisher: Arc<RecordingPublisher>,
    clock: Arc<ManualClock>,
}

async fn runs() -> Runs {
    let publisher = Arc::new(RecordingPublisher::default());
    runs_publishing_with(publisher.clone(), publisher).await
}

/// [`runs`], with Commands sent to `commands`.
async fn runs_publishing_with(
    commands: Arc<dyn CommandPublisher>,
    publisher: Arc<RecordingPublisher>,
) -> Runs {
    let Household {
        mut home,
        owner,
        member,
        ..
    } = household().await;
    let clock = Arc::new(ManualClock::new(Utc::now().trunc_subsecs(6)));
    home.state.commands = commands;
    home.state.automations = Arc::new(AutomationEngine::new(clock.clone()));
    let home = home.rebuilt();
    Runs {
        home,
        owner,
        member,
        publisher,
        clock,
    }
}

impl Runs {
    async fn ask(&self, name: &str, client: &Client, action: Value) -> Value {
        self.home
            .ask_on(path(&self.home, name), client, action)
            .await
    }

    /// An online Device that joined the Home.
    async fn device(&self, external_id: &str, name: &str) -> Device {
        let device = self
            .home
            .state
            .registry
            .upsert_from_join(
                &self.home.state,
                Protocol::Zigbee,
                external_id,
                name,
                Some(DeviceType::Light),
                None,
            )
            .await
            .unwrap();
        self.home.state.state_cache.set_online(device.id, true);
        device
    }

    /// An Automation that turns each Device on, created by the Owner.
    async fn automation(&self, devices: &[&Device]) -> String {
        let door = self.device("0xa417000000000099", "Front door").await;
        let actions: Vec<Value> = devices
            .iter()
            .map(|device| json!({ "deviceId": device.id, "payload": { "state": "ON" } }))
            .collect();
        let reply = self
            .ask(
                "local link",
                &self.owner,
                json!({ "type": "createAutomation", "automation": {
                    "name": "Lights on",
                    "enabled": true,
                    "triggers": [{
                        "kind": "state",
                        "deviceId": door.id,
                        "field": "state",
                        "match": { "kind": "equals", "value": "ON" },
                    }],
                    "conditions": [],
                    "actions": actions,
                }}),
            )
            .await;
        body_of(reply, "automation")["automation"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn membership_id(&self, user_id: &str) -> Value {
        let members = self
            .home
            .ask(&self.owner, json!({ "type": "listMembers" }))
            .await;
        members["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|member| member["userId"] == user_id)
            .unwrap()["id"]
            .clone()
    }

    /// The Device reports its new state, confirming the Commands it took.
    async fn report(&self, device: &Device) {
        nemu_home::devices::record_state(&self.home.state, device, json!({ "state": "ON" }), false)
            .await;
    }

    async fn list_runs(&self, client: &Client, automation_id: &str, cursor: Option<&str>) -> Value {
        let mut request = json!({ "type": "listAutomationRuns", "automationId": automation_id });
        if let Some(cursor) = cursor {
            request["cursor"] = json!(cursor);
        }
        body_of(self.home.ask(client, request).await, "automationRuns")
    }

    async fn run_now(&self, name: &str, client: &Client, automation_id: &str) -> Value {
        let reply = self
            .ask(
                name,
                client,
                json!({ "type": "runAutomationNow", "automationId": automation_id }),
            )
            .await;
        body_of(reply, "automationRun")["run"].clone()
    }
}

/// The next `automationRunFinished` push.
async fn run_finished(events: &mut tokio::sync::broadcast::Receiver<DeviceEvent>) -> (Uuid, Uuid) {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            if let DeviceEvent::AutomationRunFinished {
                automation_id,
                run_id,
            } = events.recv().await.unwrap()
            {
                return (automation_id, run_id);
            }
        }
    })
    .await
    .expect("a run finishes")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn any_membership_runs_an_automation_now_on_either_path() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        for who in ["owner", "member"] {
            let runs = runs().await;
            let lamp = runs.device("0xa417000000000001", "Lamp").await;
            let automation_id = runs.automation(&[&lamp]).await;
            let (client, user_id, email) = match who {
                "owner" => (&runs.owner, "owner-1", "owner@example.com"),
                _ => (&runs.member, "member-1", "member@example.com"),
            };

            let run = runs.run_now(name, client, &automation_id).await;

            let run_id = run["id"].as_str().unwrap().to_owned();
            let command_id = format!("automation:{automation_id}:{run_id}:0");
            assert_eq!(run["automationId"], automation_id.as_str(), "{name} {who}");
            assert_eq!(
                run["startedBy"],
                json!({
                    "kind": "runNow",
                    "membershipId": runs.membership_id(user_id).await,
                    "by": { "accountId": user_id, "name": email },
                }),
                "{name} {who}"
            );
            assert_eq!(run["chainDepth"], 0, "{name} {who}");
            assert_eq!(run["result"], "onTime", "{name} {who}");
            assert_eq!(run["skipReason"], Value::Null, "{name} {who}");
            assert_eq!(run["outcome"], "pending", "{name} {who}");
            assert_eq!(run["ranAt"], run["dueAt"], "{name} {who}");
            assert_eq!(run["finishedAt"], Value::Null, "{name} {who}");
            assert_eq!(
                run["actions"],
                json!([{
                    "position": 0,
                    "deviceId": lamp.id,
                    "deviceName": "Lamp",
                    "commandId": command_id,
                    "outcome": "accepted",
                    "errorCode": null,
                }]),
                "{name} {who}"
            );
            let published = runs.publisher.published();
            assert_eq!(published.len(), 1, "{name} {who}");
            assert_eq!(published[0].command_id, command_id, "{name} {who}");
            assert_eq!(
                published[0].payload,
                json!({ "state": "ON" }),
                "{name} {who}"
            );
        }
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_run_is_final_once_every_command_is_and_is_never_retried() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let confirmed = runs.device("0xa417000000000001", "Lamp").await;
    let failed = runs.device("0xa417000000000002", "Fan").await;
    let unconfirmed = runs.device("0xa417000000000003", "Heater").await;
    let automation_id = runs.automation(&[&confirmed, &failed, &unconfirmed]).await;
    let mut events = runs.home.state.events.subscribe();

    let run = runs.run_now("relay", &runs.member, &automation_id).await;
    let run_id = run["id"].as_str().unwrap().to_owned();
    let command = |position: usize| format!("automation:{automation_id}:{run_id}:{position}");
    runs.report(&confirmed).await;
    nemu_home::commands::fail_device_command(&runs.home.state, failed.id, &command(1)).await;
    let pending = runs.list_runs(&runs.owner, &automation_id, None).await;
    assert_eq!(pending["runs"][0]["outcome"], "pending", "{pending}");
    nemu_home::commands::sweep(&runs.home.state, Utc::now() + Duration::seconds(31))
        .await
        .unwrap();

    let finished = run_finished(&mut events).await;
    assert_eq!(
        finished,
        (automation_id.parse().unwrap(), run_id.parse().unwrap())
    );
    let page = runs.list_runs(&runs.owner, &automation_id, None).await;
    let run = &page["runs"][0];
    assert_eq!(run["id"], run_id.as_str(), "{page}");
    assert_eq!(run["outcome"], "partlyFailed", "{run}");
    assert!(run["finishedAt"].is_string(), "{run}");
    let outcomes: Vec<(Value, Value, Value)> = run["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|action| {
            (
                action["commandId"].clone(),
                action["outcome"].clone(),
                action["errorCode"].clone(),
            )
        })
        .collect();
    assert_eq!(
        outcomes,
        vec![
            (json!(command(0)), json!("confirmed"), Value::Null),
            (json!(command(1)), json!("failed"), json!("failed")),
            (
                json!(command(2)),
                json!("unconfirmed"),
                json!("unconfirmed")
            ),
        ]
    );
    // Each action went out once, in any order: nothing failed was sent
    // again.
    let mut sent: Vec<String> = runs
        .publisher
        .published()
        .into_iter()
        .map(|published| published.command_id)
        .collect();
    sent.sort();
    assert_eq!(sent, vec![command(0), command(1), command(2)]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_run_succeeds_when_every_command_is_confirmed_and_fails_when_none_is() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let automation_id = runs.automation(&[&lamp]).await;
    let mut events = runs.home.state.events.subscribe();

    let run = runs
        .run_now("local link", &runs.owner, &automation_id)
        .await;
    runs.report(&lamp).await;
    let (_, finished) = run_finished(&mut events).await;
    assert_eq!(finished.to_string(), run["id"].as_str().unwrap());
    let page = runs.list_runs(&runs.member, &automation_id, None).await;
    assert_eq!(page["runs"][0]["outcome"], "succeeded", "{page}");
    assert_eq!(
        page["runs"][0]["actions"][0]["outcome"], "confirmed",
        "{page}"
    );

    // A publish that fails is final at once: the reply already has it.
    let run_id_of_next = |run: &Value| run["id"].as_str().unwrap().to_owned();
    runs.home.state.updater = Arc::new(MaintenanceUpdater);
    let runs = Runs {
        home: runs.home.rebuilt(),
        ..runs
    };
    let failed = runs.run_now("relay", &runs.member, &automation_id).await;
    assert_eq!(failed["outcome"], "failed", "{failed}");
    assert!(failed["finishedAt"].is_string(), "{failed}");
    assert_eq!(failed["actions"][0]["outcome"], "failed", "{failed}");
    assert_eq!(failed["actions"][0]["errorCode"], "maintenance", "{failed}");
    let (_, finished) = run_finished(&mut events).await;
    assert_eq!(finished.to_string(), run_id_of_next(&failed));
}

/// Story 45: the adapter can fail a Command after its Device confirmed it.
/// The run's action and result follow, whether the run had finished or not,
/// and a finished run is pushed again so its attention follows too.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_command_failed_after_it_was_confirmed_fails_its_run_action() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    nemu_home::automations::engine::start(&runs.home.state).await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let fan = runs.device("0xa417000000000002", "Fan").await;
    let mut events = runs.home.state.events.subscribe();

    // A finished run.
    let lamp_only = runs.automation(&[&lamp]).await;
    let run = runs.run_now("local link", &runs.owner, &lamp_only).await;
    let run_id = run["id"].as_str().unwrap().to_owned();
    runs.report(&lamp).await;
    run_finished(&mut events).await;
    let page = runs.list_runs(&runs.member, &lamp_only, None).await;
    assert_eq!(page["runs"][0]["outcome"], "succeeded", "{page}");
    let command = format!("automation:{lamp_only}:{run_id}:0");
    nemu_home::commands::fail_device_command(&runs.home.state, lamp.id, &command).await;
    let (_, again) = run_finished(&mut events).await;
    assert_eq!(again.to_string(), run_id);
    let page = runs.list_runs(&runs.member, &lamp_only, None).await;
    assert_eq!(page["runs"][0]["outcome"], "failed", "{page}");
    assert_eq!(page["runs"][0]["actions"][0]["outcome"], "failed", "{page}");
    assert_eq!(
        page["runs"][0]["actions"][0]["errorCode"], "failed",
        "{page}"
    );

    // A run still waiting on another Command.
    let both = runs.automation(&[&lamp, &fan]).await;
    let run = runs.run_now("local link", &runs.owner, &both).await;
    let run_id = run["id"].as_str().unwrap().to_owned();
    runs.report(&lamp).await;
    let command = format!("automation:{both}:{run_id}:0");
    nemu_home::commands::fail_device_command(&runs.home.state, lamp.id, &command).await;
    runs.report(&fan).await;
    let (_, finished) = run_finished(&mut events).await;
    assert_eq!(finished.to_string(), run_id);
    let page = runs.list_runs(&runs.member, &both, None).await;
    assert_eq!(page["runs"][0]["outcome"], "partlyFailed", "{page}");
    assert_eq!(page["runs"][0]["actions"][0]["outcome"], "failed", "{page}");
    assert_eq!(
        page["runs"][0]["actions"][1]["outcome"], "confirmed",
        "{page}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_run_sends_its_actions_at_once() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let publisher = Arc::new(RecordingPublisher::default());
    // Each publish waits until all three are in flight.
    let gated = Arc::new(Gated {
        inner: publisher.clone(),
        together: tokio::sync::Barrier::new(3),
    });
    let runs = runs_publishing_with(gated, publisher).await;
    let lamps = [
        runs.device("0xa417000000000001", "Lamp 1").await,
        runs.device("0xa417000000000002", "Lamp 2").await,
        runs.device("0xa417000000000003", "Lamp 3").await,
    ];
    let automation_id = runs.automation(&[&lamps[0], &lamps[1], &lamps[2]]).await;

    let run = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        runs.run_now("local link", &runs.member, &automation_id),
    )
    .await
    .expect("the three Commands are in flight together");

    let outcomes: Vec<&Value> = run["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|action| &action["outcome"])
        .collect();
    assert_eq!(outcomes, vec!["accepted", "accepted", "accepted"]);
    assert_eq!(runs.publisher.published().len(), 3);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_run_now_returns_the_same_run_and_sends_nothing_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let runs = runs().await;
        let lamp = runs.device("0xa417000000000001", "Lamp").await;
        let automation_id = runs.automation(&[&lamp]).await;
        let request = json!({ "type": "runAutomationNow", "automationId": automation_id });
        let request_id = Uuid::new_v4().to_string();

        let first = runs
            .home
            .ask_as(
                path(&runs.home, name),
                &runs.member,
                &request_id,
                request.clone(),
            )
            .await;
        let retry = runs
            .home
            .ask_as(path(&runs.home, name), &runs.member, &request_id, request)
            .await;

        assert_eq!(retry, first, "{name}");
        assert_eq!(runs.publisher.published().len(), 1, "{name}");
        let page = runs.list_runs(&runs.owner, &automation_id, None).await;
        assert_eq!(page["runs"].as_array().unwrap().len(), 1, "{name}: {page}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_runs_list_pages_newest_first() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let automation_id = runs.automation(&[&lamp]).await;
    let mut ids = Vec::new();
    for _ in 0..12 {
        let run = runs
            .run_now("local link", &runs.member, &automation_id)
            .await;
        ids.push(run["id"].as_str().unwrap().to_owned());
        runs.clock.advance(Duration::minutes(1));
    }
    ids.reverse();

    let first = runs.list_runs(&runs.member, &automation_id, None).await;
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let older = runs
        .list_runs(&runs.member, &automation_id, Some(&cursor))
        .await;

    let page_ids = |page: &Value| -> Vec<String> {
        page["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|run| run["id"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(first["automationId"], automation_id.as_str());
    assert_eq!(page_ids(&first), ids[..10]);
    assert_eq!(page_ids(&older), ids[10..]);
    assert_eq!(older["nextCursor"], Value::Null);

    let small = body_of(
        runs.home
            .ask(
                &runs.member,
                json!({ "type": "listAutomationRuns", "automationId": automation_id, "limit": 3 }),
            )
            .await,
        "automationRuns",
    );
    assert_eq!(page_ids(&small), ids[..3]);

    let bad = runs
        .home
        .ask(
            &runs.member,
            json!({ "type": "listAutomationRuns", "automationId": automation_id, "cursor": "nope" }),
        )
        .await;
    assert_eq!(code(&bad), "invalid_cursor", "{bad}");
    let too_many = runs
        .home
        .ask(
            &runs.member,
            json!({ "type": "listAutomationRuns", "automationId": automation_id, "limit": 11 }),
        )
        .await;
    assert_eq!(code(&too_many), "protocol_mismatch", "{too_many}");
    let missing = runs
        .home
        .ask(
            &runs.member,
            json!({ "type": "listAutomationRuns", "automationId": Uuid::new_v4() }),
        )
        .await;
    assert_eq!(code(&missing), "automation_not_found", "{missing}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_retention_sweep_keeps_30_days_and_200_runs_by_the_engine_clock() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let busy = runs.automation(&[&lamp]).await;
    let quiet = runs.automation(&[&lamp]).await;
    let started = runs.clock.now();
    let old = runs.run_now("local link", &runs.member, &quiet).await;
    runs.clock.advance(Duration::days(2));
    let recent = runs.run_now("local link", &runs.member, &quiet).await;
    for minute in 0..205 {
        nemu_home::test_support::record_skipped_automation_run_at(
            &runs.home.state.db,
            busy.parse().unwrap(),
            started + Duration::minutes(minute),
        )
        .await;
    }

    // Day 31 after the first run: it is past 30 days; the second isn't.
    runs.clock
        .set(started + Duration::days(30) + Duration::minutes(1));
    nemu_home::automations::sweep_runs(&runs.home.state)
        .await
        .unwrap();

    let kept = runs.list_runs(&runs.member, &quiet, None).await;
    let kept_ids: Vec<&Value> = kept["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|run| &run["id"])
        .collect();
    assert_eq!(kept_ids, vec![&recent["id"]], "{old}");
    let mut busy_runs = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = runs.list_runs(&runs.member, &busy, cursor.as_deref()).await;
        busy_runs.extend(page["runs"].as_array().unwrap().iter().cloned());
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    assert_eq!(busy_runs.len(), 200);
    // The five oldest went.
    let oldest_kept: chrono::DateTime<Utc> = busy_runs.last().unwrap()["dueAt"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(oldest_kept, started + Duration::minutes(5));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_removed_device_marks_its_automations_and_their_runs_are_skipped() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let fan = runs.device("0xa417000000000002", "Fan").await;
    let uses_lamp = runs.automation(&[&lamp, &fan]).await;
    let fan_only = runs.automation(&[&fan]).await;
    let mut events = runs.home.state.events.subscribe();

    runs.home
        .state
        .registry
        .mark_left(&runs.home.state, Protocol::Zigbee, &lamp.external_id)
        .await
        .unwrap();

    let changed = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            if let DeviceEvent::AutomationChanged { automation_id, .. } =
                events.recv().await.unwrap()
            {
                return automation_id;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(changed.to_string(), uses_lamp);
    let read = body_of(
        runs.home
            .ask(
                &runs.member,
                json!({ "type": "getAutomation", "automationId": uses_lamp }),
            )
            .await,
        "automation",
    );
    assert_eq!(
        read["automation"]["needsAttention"],
        json!({
            "reason": "deviceRemoved",
            "devices": [{ "deviceId": lamp.id, "deviceName": "Lamp" }],
        })
    );
    assert_eq!(read["automation"]["actions"][0]["deviceName"], "Lamp");
    let untouched = body_of(
        runs.home
            .ask(
                &runs.member,
                json!({ "type": "getAutomation", "automationId": fan_only }),
            )
            .await,
        "automation",
    );
    assert_eq!(untouched["automation"]["needsAttention"], Value::Null);

    let skipped = runs.run_now("relay", &runs.member, &uses_lamp).await;
    assert_eq!(skipped["result"], "skipped", "{skipped}");
    assert_eq!(skipped["skipReason"], "deviceRemoved", "{skipped}");
    assert_eq!(skipped["outcome"], Value::Null, "{skipped}");
    assert_eq!(skipped["ranAt"], Value::Null, "{skipped}");
    assert_eq!(skipped["actions"], json!([]), "{skipped}");
    let (_, finished) = run_finished(&mut events).await;
    assert_eq!(finished.to_string(), skipped["id"].as_str().unwrap());
    assert!(runs.publisher.published().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_run_cut_off_by_a_restart_finishes_from_the_ledger() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let automation_id = runs.automation(&[&lamp]).await;
    runs.run_now("local link", &runs.member, &automation_id)
        .await;

    let restarted = runs
        .home
        .restarted_on(Arc::new(nemu_system::HostReader::rooted_at("/")));
    let mut events = restarted.state.events.subscribe();
    nemu_home::automations::spawn(restarted.state.clone());
    nemu_home::commands::sweep(&restarted.state, Utc::now() + Duration::seconds(31))
        .await
        .unwrap();

    run_finished(&mut events).await;
    let page = runs.list_runs(&runs.member, &automation_id, None).await;
    assert_eq!(page["runs"][0]["outcome"], "failed", "{page}");
    assert_eq!(
        page["runs"][0]["actions"][0]["outcome"], "unconfirmed",
        "{page}"
    );
}

/// Publishes through `inner` once `together` publishes are in flight.
struct Gated {
    inner: Arc<RecordingPublisher>,
    together: tokio::sync::Barrier,
}

impl CommandPublisher for Gated {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        topic_id: &'a str,
        payload: &'a Value,
        command_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move {
            self.together.wait().await;
            self.inner
                .publish_set(protocol, topic_id, payload, command_id)
                .await
        })
    }

    fn permit_join(&self, seconds: u32) -> PublishFuture<'_, ()> {
        self.inner.permit_join(seconds)
    }

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        from: &'a str,
        to: &'a str,
    ) -> PublishFuture<'a, ()> {
        self.inner.rename_device(protocol, from, to)
    }

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        external_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        self.inner.remove_device(protocol, external_id)
    }

    fn commission(&self, payload: Value) -> PublishFuture<'_, Value> {
        self.inner.commission(payload)
    }

    fn cancel_commission(&self) -> PublishFuture<'_, Value> {
        self.inner.cancel_commission()
    }
}

/// An Updater holding maintenance, so Core admits no new Command.
struct MaintenanceUpdater;

impl UpdaterControl for MaintenanceUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err("not under test".to_string())
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn switch_channel(&self, _channel: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".to_string())
    }

    fn maintenance_mode(&self) -> bool {
        true
    }

    fn open_link(&self, _client: &str, _offer: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_trigger_source_fires_an_enabled_automation_through_the_engine() {
    use nemu_home::automations::engine::{Firing, Timing, fire};
    use nemu_home::automations::model::TriggerKind;

    let _home = nemu_db::HOME_TABLES.lock().await;
    let runs = runs().await;
    let lamp = runs.device("0xa417000000000001", "Lamp").await;
    let automation_id = runs.automation(&[&lamp]).await;
    let trigger_id = Uuid::new_v4();
    let firing = Firing {
        automation_id: automation_id.parse().unwrap(),
        trigger_id,
        trigger_kind: TriggerKind::Time,
        due_at: runs.clock.now() - Duration::minutes(5),
        timing: Timing::Late,
        chain_depth: 0,
    };

    let run = fire(&runs.home.state, firing.clone())
        .await
        .unwrap()
        .expect("an enabled Automation runs");
    let run = serde_json::to_value(run).unwrap();
    assert_eq!(
        run["startedBy"],
        json!({ "kind": "trigger", "triggerId": trigger_id, "triggerKind": "time" })
    );
    assert_eq!(run["result"], "late");
    assert_eq!(run["outcome"], "pending");
    assert_eq!(runs.publisher.published().len(), 1);

    runs.ask(
        "local link",
        &runs.member,
        json!({ "type": "setAutomationEnabled", "automationId": automation_id, "enabled": false }),
    )
    .await;
    let disabled = fire(&runs.home.state, firing).await.unwrap();
    assert!(disabled.is_none(), "{disabled:?}");
    assert_eq!(runs.publisher.published().len(), 1);
}
