//! Final Command outcomes, driven the way adapters and the retention sweep
//! settle Commands.

use std::sync::Arc;

use chrono::{Duration, Utc};
use serde_json::json;
use tokio::sync::broadcast;

use super::{CommandError, FinalCommandOutcome, execute_set, fail_device_command, sweep};
use crate::devices::{Device, DeviceType, Protocol, record_state};
use crate::ledger::CommandOutcome;
use crate::state::Home;
use crate::test_support::{self, RecordingPublisher};

const CONTROLLER_ID: &str = "nemu_00000000feedbeef";

fn home_recording() -> (Home, Arc<RecordingPublisher>) {
    let publisher = Arc::new(RecordingPublisher::default());
    let mut home = test_support::home(test_support::test_pool(), CONTROLLER_ID);
    home.commands = publisher.clone();
    (home, publisher)
}

/// A light that has reported, so it is available for Commands.
async fn reporting_light(home: &Home) -> Device {
    let external_id = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
    let device = home
        .registry
        .upsert_from_join(
            home,
            Protocol::Zigbee,
            &external_id,
            &format!("Lamp {external_id}"),
            Some(DeviceType::Light),
            None,
        )
        .await
        .unwrap();
    record_state(home, &device, json!({ "state": "OFF" }), true).await;
    device
}

fn command_id(name: &str) -> String {
    format!("test:{name}:{}", uuid::Uuid::new_v4())
}

/// The final outcome broadcast for `command_id`, skipping other Commands
/// the shared test database settles meanwhile.
fn settled(
    outcomes: &mut broadcast::Receiver<FinalCommandOutcome>,
    command_id: &str,
) -> Vec<FinalCommandOutcome> {
    let mut seen = Vec::new();
    while let Ok(outcome) = outcomes.try_recv() {
        if outcome.command_id == command_id {
            seen.push(outcome);
        }
    }
    seen
}

fn outcome(
    command_id: &str,
    device: &Device,
    outcome: CommandOutcome,
    code: Option<&str>,
) -> FinalCommandOutcome {
    FinalCommandOutcome {
        command_id: command_id.to_string(),
        device_id: Some(device.id),
        outcome,
        error_code: code.map(str::to_string),
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_ledger_broadcasts_each_final_command_outcome() {
    let _ledger = test_support::COMMAND_LEDGER.lock().await;
    let (home, publisher) = home_recording();
    let lamp = reporting_light(&home).await;
    let mut outcomes = home.command_outcomes.subscribe();

    // Confirmed by the Device's next state report.
    let confirmed = command_id("confirmed");
    let accepted = execute_set(&home, &confirmed, lamp.id, json!({ "state": "ON" }), 0)
        .await
        .unwrap();
    assert_eq!(accepted, CommandOutcome::Accepted);
    assert!(settled(&mut outcomes, &confirmed).is_empty());
    assert_eq!(publisher.published().last().unwrap().command_id, confirmed);
    record_state(&home, &lamp, json!({ "state": "ON" }), false).await;
    assert_eq!(
        settled(&mut outcomes, &confirmed),
        [outcome(&confirmed, &lamp, CommandOutcome::Confirmed, None)]
    );

    // Failed by the adapter.
    let failed = command_id("failed");
    execute_set(&home, &failed, lamp.id, json!({ "state": "OFF" }), 0)
        .await
        .unwrap();
    fail_device_command(&home, lamp.id, &failed).await;
    assert_eq!(
        settled(&mut outcomes, &failed),
        [outcome(
            &failed,
            &lamp,
            CommandOutcome::Failed,
            Some("failed")
        )]
    );

    // Never confirmed before the deadline.
    let unconfirmed = command_id("unconfirmed");
    execute_set(&home, &unconfirmed, lamp.id, json!({ "state": "ON" }), 0)
        .await
        .unwrap();
    sweep(&home, Utc::now() + Duration::seconds(31))
        .await
        .unwrap();
    assert_eq!(
        settled(&mut outcomes, &unconfirmed),
        [outcome(
            &unconfirmed,
            &lamp,
            CommandOutcome::Unconfirmed,
            Some("unconfirmed")
        )]
    );

    // Never published.
    let refused = command_id("refused");
    publisher.refuse(&refused);
    let error = execute_set(&home, &refused, lamp.id, json!({ "state": "ON" }), 0)
        .await
        .unwrap_err();
    assert!(matches!(error, CommandError::Mqtt(_)));
    assert_eq!(
        settled(&mut outcomes, &refused),
        [outcome(
            &refused,
            &lamp,
            CommandOutcome::Failed,
            Some("mqtt_error")
        )]
    );
}
