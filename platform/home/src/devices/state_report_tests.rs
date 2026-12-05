use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast;

use super::record_state;
use crate::devices::{Device, DeviceStateChange, DeviceType, Protocol};
use crate::events::DeviceEvent;
use crate::state::Home;
use crate::test_support;

const CONTROLLER_ID: &str = "nemu_00000000feedbeef";

async fn joined(home: &Home, device_type: DeviceType) -> Device {
    let external_id = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
    home.registry
        .upsert_from_join(
            home,
            Protocol::Zigbee,
            &external_id,
            &format!("Device {external_id}"),
            Some(device_type),
            None,
        )
        .await
        .unwrap()
}

/// The changes broadcast so far, by field name.
fn received(changes: &mut broadcast::Receiver<DeviceStateChange>) -> Vec<DeviceStateChange> {
    let mut seen = Vec::new();
    while let Ok(change) = changes.try_recv() {
        seen.push(change);
    }
    seen.sort_by(|a, b| a.field.cmp(&b.field));
    seen
}

fn fields(changes: &[DeviceStateChange]) -> Vec<(&str, Option<&JsonValue>, &JsonValue)> {
    changes
        .iter()
        .map(|change| {
            (
                change.field.as_str(),
                change.previous.as_ref(),
                &change.current,
            )
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_state_report_publishes_each_changed_field_with_its_previous_value() {
    let pool = test_support::test_pool();
    let home = test_support::home(pool.clone(), CONTROLLER_ID);
    let lamp = joined(&home, DeviceType::Light).await;
    let mut changes = home.state_cache.subscribe();
    let mut events = home.events.subscribe();

    record_state(
        &home,
        &lamp,
        json!({ "state": "ON", "brightness": 120 }),
        false,
    )
    .await;
    let first = received(&mut changes);
    assert_eq!(
        fields(&first),
        [
            ("brightness", None, &json!(120)),
            ("state", None, &json!("ON")),
        ]
    );
    assert!(first.iter().all(|change| change.device_id == lamp.id));
    assert!(first.iter().all(|change| change.chain_depth == 0));

    record_state(
        &home,
        &lamp,
        json!({ "state": "OFF", "brightness": 120 }),
        false,
    )
    .await;
    let second = received(&mut changes);
    assert_eq!(
        fields(&second),
        [("state", Some(&json!("ON")), &json!("OFF"))]
    );
    assert_eq!(second[0].epoch, first[0].epoch);

    // The event stream clients watch is unchanged.
    let mut states = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let DeviceEvent::DeviceState { device_id, state } = event {
            states.push((device_id, state));
        }
    }
    assert_eq!(
        states,
        [
            (
                lamp.id.to_string(),
                json!({ "state": "ON", "brightness": 120 })
            ),
            (
                lamp.id.to_string(),
                json!({ "state": "OFF", "brightness": 120 })
            ),
        ]
    );
    assert_eq!(
        home.state_cache.get_state(lamp.id),
        Some(json!({ "state": "OFF", "brightness": 120 }))
    );

    // A Core restart starts a new State epoch with no previous values.
    let restarted = test_support::home(pool, CONTROLLER_ID);
    restarted
        .registry
        .load_from_db(&restarted.db)
        .await
        .unwrap();
    let mut after_restart = restarted.state_cache.subscribe();
    record_state(&restarted, &lamp, json!({ "state": "OFF" }), true).await;
    let third = received(&mut after_restart);
    assert_eq!(fields(&third), [("state", None, &json!("OFF"))]);
    assert_ne!(third[0].epoch, first[0].epoch);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_report_that_confirms_a_command_carries_its_chain_depth() {
    let _ledger = test_support::COMMAND_LEDGER.lock().await;
    let mut home = test_support::home(test_support::test_pool(), CONTROLLER_ID);
    home.commands = std::sync::Arc::new(test_support::RecordingPublisher::default());
    let lamp = joined(&home, DeviceType::Light).await;
    record_state(&home, &lamp, json!({ "state": "OFF" }), true).await;
    let mut changes = home.state_cache.subscribe();

    let command_id = format!("test:chained:{}", uuid::Uuid::new_v4());
    crate::commands::execute_set(&home, &command_id, lamp.id, json!({ "state": "ON" }), 2)
        .await
        .unwrap();
    // The broker replaying old state confirms nothing.
    record_state(
        &home,
        &lamp,
        json!({ "state": "OFF", "linkquality": 90 }),
        true,
    )
    .await;
    assert_eq!(
        received(&mut changes)
            .iter()
            .map(|change| (change.field.as_str(), change.chain_depth))
            .collect::<Vec<_>>(),
        [("linkquality", 0)]
    );

    record_state(
        &home,
        &lamp,
        json!({ "state": "ON", "linkquality": 90 }),
        false,
    )
    .await;
    let confirmed = received(&mut changes);
    assert_eq!(
        fields(&confirmed),
        [("state", Some(&json!("OFF")), &json!("ON"))]
    );
    assert_eq!(confirmed[0].chain_depth, 2);

    // Later reports are not tied to the Command.
    record_state(
        &home,
        &lamp,
        json!({ "state": "OFF", "linkquality": 90 }),
        false,
    )
    .await;
    assert_eq!(received(&mut changes)[0].chain_depth, 0);
}
