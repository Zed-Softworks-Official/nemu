//! NEM-416: Owners and Members create, edit and delete the Home's
//! Automations through Core's sealed request handler, on a Local link and
//! over the Relay.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use serde_json::{Value, json};
use uuid::Uuid;

use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};
use nemu_home::devices::{DeviceType, Protocol};
use nemu_relay::handler::RequestPath;

/// Both paths a client reaches Core on.
const PATHS: [&str; 2] = ["local link", "relay"];

fn path(home: &Home, name: &str) -> RequestPath {
    match name {
        "relay" => RequestPath::RELAY,
        _ => home.link(),
    }
}

async fn ask(home: &Home, name: &str, client: &Client, action: Value) -> Value {
    home.ask_on(path(home, name), client, action).await
}

/// A Device that joined the Home, by its id.
async fn device(home: &Home, external_id: &str, name: &str, device_type: DeviceType) -> Uuid {
    home.state
        .registry
        .upsert_from_join(
            &home.state,
            Protocol::Zigbee,
            external_id,
            name,
            Some(device_type),
            None,
        )
        .await
        .unwrap()
        .id
}

/// The Devices most tests use: a porch light and a front door sensor.
struct Devices {
    light: Uuid,
    door: Uuid,
}

async fn devices(home: &Home) -> Devices {
    Devices {
        light: device(home, "0xa416000000000001", "Porch light", DeviceType::Light).await,
        door: device(
            home,
            "0xa416000000000002",
            "Front door",
            DeviceType::Contact,
        )
        .await,
    }
}

/// "When the front door opens, turn the porch light on": needs no Home
/// timezone or location.
fn door_opens_light_on(devices: &Devices, name: &str) -> Value {
    json!({
        "name": name,
        "enabled": true,
        "triggers": [{
            "kind": "state",
            "deviceId": devices.door,
            "field": "contact",
            "match": { "kind": "equals", "value": false },
        }],
        "conditions": [],
        "actions": [{ "deviceId": devices.light, "payload": { "state": "ON" } }],
    })
}

async fn create(home: &Home, name: &str, client: &Client, automation: Value) -> Value {
    let reply = ask(
        home,
        name,
        client,
        json!({ "type": "createAutomation", "automation": automation }),
    )
    .await;
    body_of(reply, "automation")["automation"].clone()
}

fn id_of(automation: &Value) -> String {
    automation["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_creates_an_automation_and_an_owner_reads_and_edits_it_on_either_path() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household {
            home,
            owner,
            member,
            ..
        } = household().await;
        let devices = devices(&home).await;

        let created = create(
            &home,
            name,
            &member,
            door_opens_light_on(&devices, "  Porch light at the door  "),
        )
        .await;
        let id = id_of(&created);
        let trigger_id = created["triggers"][0]["id"].as_str().unwrap().to_owned();
        assert_eq!(created["name"], "Porch light at the door", "{name}");
        assert_eq!(created["enabled"], true, "{name}");
        assert_eq!(created["needsAttention"], Value::Null, "{name}");
        let by_member = json!({ "accountId": "member-1", "name": "member@example.com" });
        assert_eq!(created["createdBy"], by_member, "{name}");
        assert_eq!(created["lastEditedBy"], by_member, "{name}");
        assert_eq!(
            created["triggers"],
            json!([{
                "id": trigger_id,
                "kind": "state",
                "deviceId": devices.door,
                "deviceName": "Front door",
                "field": "contact",
                "match": { "kind": "equals", "value": false },
                "holdMinutes": null,
            }]),
            "{name}"
        );
        assert_eq!(created["conditions"], json!([]), "{name}");
        assert_eq!(
            created["actions"],
            json!([{
                "deviceId": devices.light,
                "deviceName": "Porch light",
                "payload": { "state": "ON" },
            }]),
            "{name}"
        );

        let read = ask(
            &home,
            name,
            &owner,
            json!({ "type": "getAutomation", "automationId": id }),
        )
        .await;
        assert_eq!(body_of(read, "automation")["automation"], created, "{name}");

        // An Owner edits the Member's Automation, keeping its trigger.
        let mut edited = door_opens_light_on(&devices, "Door light");
        edited["triggers"][0]["id"] = json!(trigger_id);
        edited["triggers"][0]["holdMinutes"] = json!(2);
        edited["conditions"] = json!([{ "kind": "state", "deviceId": devices.light,
            "field": "state", "match": { "kind": "equals", "value": "OFF" } }]);
        let updated = ask(
            &home,
            name,
            &owner,
            json!({ "type": "updateAutomation", "automationId": id, "automation": edited }),
        )
        .await;
        let updated = body_of(updated, "automation")["automation"].clone();
        assert_eq!(updated["name"], "Door light", "{name}");
        assert_eq!(updated["triggers"][0]["id"], trigger_id.as_str(), "{name}");
        assert_eq!(updated["triggers"][0]["holdMinutes"], 2, "{name}");
        assert_eq!(
            updated["conditions"][0]["deviceName"], "Porch light",
            "{name}"
        );
        assert_eq!(updated["createdBy"], by_member, "{name}");
        assert_eq!(updated["createdAt"], created["createdAt"], "{name}");
        assert_eq!(
            updated["lastEditedBy"],
            json!({ "accountId": "owner-1", "name": "owner@example.com" }),
            "{name}"
        );

        let disabled = ask(
            &home,
            name,
            &member,
            json!({ "type": "setAutomationEnabled", "automationId": id, "enabled": false }),
        )
        .await;
        let disabled = body_of(disabled, "automation")["automation"].clone();
        assert_eq!(disabled["enabled"], false, "{name}");
        assert_eq!(disabled["lastEditedBy"], by_member, "{name}");

        let listed = ask(&home, name, &member, json!({ "type": "listAutomations" })).await;
        assert_eq!(
            body_of(listed, "automations")["automations"],
            json!([{
                "id": id,
                "name": "Door light",
                "enabled": false,
                "needsAttention": null,
                "triggerKinds": ["state"],
                "firstTrigger": updated["triggers"][0],
                "conditionCount": 1,
                "actionCount": 1,
                "lastRun": null,
                "updatedAt": disabled["updatedAt"],
            }]),
            "{name}"
        );

        let deleted = ask(
            &home,
            name,
            &member,
            json!({ "type": "deleteAutomation", "automationId": id }),
        )
        .await;
        assert_eq!(
            body_of(deleted, "automationDeleted"),
            json!({ "automationId": id }),
            "{name}"
        );
        for gone in [
            json!({ "type": "getAutomation", "automationId": id }),
            json!({ "type": "deleteAutomation", "automationId": id }),
            json!({ "type": "setAutomationEnabled", "automationId": id, "enabled": true }),
            json!({ "type": "updateAutomation", "automationId": id,
                "automation": door_opens_light_on(&devices, "Again") }),
        ] {
            let refused = ask(&home, name, &owner, gone.clone()).await;
            assert_eq!(code(&refused), "automation_not_found", "{name} {gone}");
        }
        let listed = ask(&home, name, &owner, json!({ "type": "listAutomations" })).await;
        assert_eq!(
            body_of(listed, "automations")["automations"],
            json!([]),
            "{name}"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_limit_is_refused_with_its_own_code_and_the_limit() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, member, .. } = household().await;
    let devices = devices(&home).await;
    let base = door_opens_light_on(&devices, "At the limit");
    let mut at_limit = base.clone();
    at_limit["triggers"] = json!(vec![base["triggers"][0].clone(); 10]);
    let condition = json!({ "kind": "state", "deviceId": devices.door, "field": "contact",
        "match": { "kind": "equals", "value": true } });
    at_limit["conditions"] = json!(vec![condition.clone(); 10]);
    at_limit["actions"] = json!(vec![base["actions"][0].clone(); 25]);
    let created = create(&home, "relay", &member, at_limit.clone()).await;
    assert_eq!(created["triggers"].as_array().unwrap().len(), 10);

    for (list, item, code_name, limit) in [
        (
            "triggers",
            base["triggers"][0].clone(),
            "too_many_triggers",
            10,
        ),
        ("conditions", condition, "too_many_conditions", 10),
        (
            "actions",
            base["actions"][0].clone(),
            "too_many_actions",
            25,
        ),
    ] {
        let mut over = at_limit.clone();
        over[list].as_array_mut().unwrap().push(item);
        let refused = ask(
            &home,
            "relay",
            &member,
            json!({ "type": "createAutomation", "automation": over }),
        )
        .await;
        assert_eq!(code(&refused), code_name, "{refused}");
        assert_eq!(refused["error"]["details"], json!({ "limit": limit }));
    }

    for n in 1..200 {
        create(
            &home,
            "local link",
            &member,
            door_opens_light_on(&devices, &format!("Rule {n}")),
        )
        .await;
    }
    let refused = ask(
        &home,
        "relay",
        &member,
        json!({ "type": "createAutomation", "automation": base }),
    )
    .await;
    assert_eq!(code(&refused), "too_many_automations", "{refused}");
    assert_eq!(refused["error"]["details"], json!({ "limit": 200 }));
    let listed = ask(
        &home,
        "relay",
        &member,
        json!({ "type": "listAutomations" }),
    )
    .await;
    assert_eq!(
        body_of(listed, "automations")["automations"]
            .as_array()
            .unwrap()
            .len(),
        200
    );
}

/// The Device reports `state`, as adapter traffic does.
async fn report(home: &Home, device_id: Uuid, state: Value) {
    let device = home.state.registry.get(device_id).await.unwrap();
    nemu_home::devices::record_state(&home.state, &device, state, false).await;
}

async fn refusal(home: &Home, client: &Client, automation: Value) -> Value {
    let reply = home
        .ask(
            client,
            json!({ "type": "createAutomation", "automation": automation }),
        )
        .await;
    assert_eq!(reply["ok"], false, "{reply}");
    reply["error"].clone()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_automation_that_breaks_a_rule_is_refused_with_the_rule_it_breaks() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let devices = devices(&home).await;
    let base = door_opens_light_on(&devices, "Rule");
    let with = |change: &dyn Fn(&mut Value)| {
        let mut automation = base.clone();
        change(&mut automation);
        automation
    };
    let at_seven = json!({ "kind": "time", "time": "07:00", "weekdays": ["mon", "fri"] });
    let at_sunset = json!({ "kind": "sun", "event": "sunset", "offsetMinutes": -30 });
    let sunset_to_sunrise = json!({ "kind": "timeWindow",
        "start": { "kind": "sun", "event": "sunset", "offsetMinutes": 0 },
        "end": { "kind": "sun", "event": "sunrise", "offsetMinutes": 0 } });

    // Without a Home timezone, nothing that reads the clock.
    for automation in [
        with(&|a| a["triggers"] = json!([at_seven])),
        with(&|a| {
            a["triggers"] = json!([{ "kind": "oneOff", "date": "2027-01-01", "time": "00:00" }])
        }),
        with(&|a| a["conditions"] = json!([{ "kind": "weekdays", "weekdays": ["sat"] }])),
    ] {
        let error = refusal(&home, &member, automation).await;
        assert_eq!(error["code"], "home_timezone_required", "{error}");
    }
    home.ask(
        &owner,
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    )
    .await;
    create(
        &home,
        "local link",
        &member,
        with(&|a| a["triggers"] = json!([at_seven])),
    )
    .await;

    // Without a Home location, no sunrise or sunset.
    for automation in [
        with(&|a| a["triggers"] = json!([at_sunset])),
        with(&|a| a["conditions"] = json!([sunset_to_sunrise])),
    ] {
        let error = refusal(&home, &member, automation).await;
        assert_eq!(error["code"], "home_location_required", "{error}");
    }
    home.ask(
        &owner,
        json!({ "type": "setHomeLocation", "latitude": 51.5, "longitude": -0.13 }),
    )
    .await;
    create(
        &home,
        "local link",
        &member,
        with(&|a| {
            a["triggers"] = json!([at_sunset]);
            a["conditions"] = json!([sunset_to_sunrise]);
        }),
    )
    .await;

    let duplicate = Uuid::new_v4();
    let invalid = [
        with(&|a| a["name"] = json!("   ")),
        with(&|a| a["name"] = json!("x".repeat(101))),
        with(&|a| a["triggers"] = json!([])),
        with(&|a| a["actions"] = json!([])),
        with(&|a| {
            let mut trigger = a["triggers"][0].clone();
            trigger["id"] = json!(duplicate);
            a["triggers"] = json!([trigger, trigger]);
        }),
        with(&|a| {
            a["conditions"] = json!([{ "kind": "timeWindow",
                "start": { "kind": "time", "time": "08:00" },
                "end": { "kind": "time", "time": "08:00" } }])
        }),
        with(&|a| {
            a["triggers"] = json!([{ "kind": "sun", "event": "sunrise", "offsetMinutes": 181 }])
        }),
        with(&|a| a["triggers"][0]["holdMinutes"] = json!(0)),
        with(&|a| a["triggers"][0]["holdMinutes"] = json!(1441)),
        with(&|a| a["triggers"][0]["field"] = json!("")),
        with(&|a| a["triggers"][0]["match"] = json!({ "kind": "equals", "value": [1] })),
        with(&|a| a["conditions"] = json!([{ "kind": "weekdays", "weekdays": ["mon", "mon"] }])),
        with(&|a| a["actions"][0]["payload"] = json!({})),
        with(&|a| a["actions"][0]["payload"] = json!({ "state": "toggle" })),
        with(&|a| {
            a["actions"][0]["payload"] = json!({ "state": "ON", "color": { "x": "TOGGLE" } })
        }),
    ];
    for automation in invalid {
        let error = refusal(&home, &member, automation.clone()).await;
        assert_eq!(error["code"], "automation_invalid", "{automation}: {error}");
    }

    // Devices must exist and be in the Home.
    let stranger = Uuid::new_v4();
    let error = refusal(
        &home,
        &member,
        with(&|a| a["actions"][0]["deviceId"] = json!(stranger)),
    )
    .await;
    assert_eq!(error["code"], "device_not_found", "{error}");
    assert_eq!(error["details"], json!({ "deviceId": stranger }));
    let gone = device(
        &home,
        "0xa416000000000003",
        "Old sensor",
        DeviceType::Contact,
    )
    .await;
    home.state
        .registry
        .mark_left(&home.state, Protocol::Zigbee, "0xa416000000000003")
        .await
        .unwrap();
    let error = refusal(
        &home,
        &member,
        with(&|a| a["triggers"][0]["deviceId"] = json!(gone)),
    )
    .await;
    assert_eq!(error["code"], "device_not_found", "{error}");
    assert_eq!(error["details"], json!({ "deviceId": gone }));

    // State triggers and conditions watch what the Device reports.
    let error = refusal(
        &home,
        &member,
        with(&|a| a["triggers"][0]["field"] = json!("temperature")),
    )
    .await;
    assert_eq!(error["code"], "field_not_observable", "{error}");
    assert_eq!(
        error["details"],
        json!({ "deviceId": devices.door, "field": "temperature" })
    );
    let error = refusal(
        &home,
        &member,
        with(&|a| {
            a["conditions"] = json!([{ "kind": "state", "deviceId": devices.light,
                "field": "occupancy", "match": { "kind": "equals", "value": true } }])
        }),
    )
    .await;
    assert_eq!(error["code"], "field_not_observable", "{error}");

    // Actions set what the Device accepts, within what it allows.
    let error = refusal(
        &home,
        &member,
        with(&|a| {
            a["actions"][0] = json!({ "deviceId": devices.door, "payload": { "contact": true } })
        }),
    )
    .await;
    assert_eq!(error["code"], "field_not_settable", "{error}");
    assert_eq!(
        error["details"],
        json!({ "deviceId": devices.door, "field": "contact" })
    );
    let error = refusal(
        &home,
        &member,
        with(&|a| a["actions"][0]["payload"] = json!({ "brightness": 100 })),
    )
    .await;
    assert_eq!(error["code"], "field_not_settable", "{error}");
    let error = refusal(
        &home,
        &member,
        with(&|a| a["actions"][0]["payload"] = json!({ "state": "BRIGHT" })),
    )
    .await;
    assert_eq!(error["code"], "value_not_allowed", "{error}");
    assert_eq!(
        error["details"],
        json!({ "deviceId": devices.light, "field": "state" })
    );

    // Once the light reports a brightness, it can be dimmed within range.
    report(
        &home,
        devices.light,
        json!({ "state": "OFF", "brightness": 10 }),
    )
    .await;
    let error = refusal(
        &home,
        &member,
        with(&|a| a["actions"][0]["payload"] = json!({ "brightness": 255 })),
    )
    .await;
    assert_eq!(error["code"], "value_not_allowed", "{error}");
    let dimmed = create(
        &home,
        "relay",
        &member,
        with(&|a| a["actions"][0]["payload"] = json!({ "state": "ON", "brightness": 102 })),
    )
    .await;
    assert_eq!(
        dimmed["actions"][0]["payload"],
        json!({ "state": "ON", "brightness": 102 })
    );
}

/// NEM-437: `above` and `below` compare numbers, so a trigger or condition
/// that uses one on a boolean or enum field could never fire or hold.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_threshold_on_a_field_that_is_not_a_number_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, member, .. } = household().await;
    let devices = devices(&home).await;
    report(
        &home,
        devices.light,
        json!({ "state": "OFF", "brightness": 10 }),
    )
    .await;
    let base = door_opens_light_on(&devices, "Threshold");
    let with = |change: &dyn Fn(&mut Value)| {
        let mut automation = base.clone();
        change(&mut automation);
        automation
    };

    // The door's contact is a boolean.
    let error = refusal(
        &home,
        &member,
        with(&|a| a["triggers"][0]["match"] = json!({ "kind": "above", "threshold": 0 })),
    )
    .await;
    assert_eq!(error["code"], "field_not_numeric", "{error}");
    assert_eq!(
        error["details"],
        json!({ "deviceId": devices.door, "field": "contact" })
    );
    // The light's state is ON or OFF.
    let error = refusal(
        &home,
        &member,
        with(&|a| {
            a["conditions"] = json!([{ "kind": "state", "deviceId": devices.light,
                "field": "state", "match": { "kind": "below", "threshold": 1 } }])
        }),
    )
    .await;
    assert_eq!(error["code"], "field_not_numeric", "{error}");
    assert_eq!(
        error["details"],
        json!({ "deviceId": devices.light, "field": "state" })
    );

    // Brightness is a number, so it takes either threshold.
    let saved = create(
        &home,
        "relay",
        &member,
        with(&|a| {
            a["triggers"][0] = json!({ "kind": "state", "deviceId": devices.light,
                "field": "brightness", "match": { "kind": "above", "threshold": 100 } });
            a["conditions"] = json!([{ "kind": "state", "deviceId": devices.light,
                "field": "brightness", "match": { "kind": "below", "threshold": 200 } }]);
        }),
    )
    .await;
    assert_eq!(saved["triggers"][0]["match"]["kind"], "above");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_write_returns_its_stored_reply_and_changes_nothing_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household { home, member, .. } = household().await;
        let devices = devices(&home).await;
        let create_request = json!({ "type": "createAutomation",
            "automation": door_opens_light_on(&devices, "Once") });
        let first = home
            .ask_as(
                path(&home, name),
                &member,
                "create-1",
                create_request.clone(),
            )
            .await;
        let id = id_of(&body_of(first.clone(), "automation")["automation"]);

        // The reply was lost; the client sends the same request again.
        let retried = home
            .ask_as(path(&home, name), &member, "create-1", create_request)
            .await;
        assert_eq!(retried, first, "{name}");
        let listed = ask(&home, name, &member, json!({ "type": "listAutomations" })).await;
        assert_eq!(
            body_of(listed, "automations")["automations"]
                .as_array()
                .unwrap()
                .len(),
            1,
            "{name}: the retry created a second Automation"
        );

        let delete_request = json!({ "type": "deleteAutomation", "automationId": id });
        let deleted = home
            .ask_as(
                path(&home, name),
                &member,
                "delete-1",
                delete_request.clone(),
            )
            .await;
        let retried = home
            .ask_as(path(&home, name), &member, "delete-1", delete_request)
            .await;
        assert_eq!(retried, deleted, "{name}");
        assert_eq!(retried["type"], "automationDeleted", "{name}: {retried}");

        let reused = home
            .ask_as(
                path(&home, name),
                &member,
                "delete-1",
                json!({ "type": "listAutomations" }),
            )
            .await;
        assert_eq!(
            reused["type"], "automations",
            "{name}: reads are never claimed"
        );
        let reused = home
            .ask_as(
                path(&home, name),
                &member,
                "create-1",
                json!({ "type": "deleteAutomation", "automationId": id }),
            )
            .await;
        assert_eq!(code(&reused), "request_id_reused", "{name}: {reused}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_automation_keeps_its_creator_and_last_editor_after_they_leave_the_home() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let devices = devices(&home).await;
    let created = create(
        &home,
        "relay",
        &member,
        door_opens_light_on(&devices, "Theirs"),
    )
    .await;
    let id = id_of(&created);

    let members = home.ask(&owner, json!({ "type": "listMembers" })).await;
    let member_id = members["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["userId"] == "member-1")
        .unwrap()["id"]
        .clone();
    let removed = home
        .ask(
            &owner,
            json!({ "type": "removeMember", "memberId": member_id }),
        )
        .await;
    assert_ne!(removed["ok"], false, "{removed}");

    let read = home
        .ask_over_relay(
            &owner,
            json!({ "type": "getAutomation", "automationId": id }),
        )
        .await;
    let read = body_of(read, "automation")["automation"].clone();
    let by_member = json!({ "accountId": "member-1", "name": "member@example.com" });
    assert_eq!(read["createdBy"], by_member);
    assert_eq!(read["lastEditedBy"], by_member);
    assert_eq!(read["enabled"], true);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_change_to_an_automation_is_audited_with_its_account() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let devices = devices(&home).await;
    let created = create(
        &home,
        "relay",
        &member,
        door_opens_light_on(&devices, "Audited"),
    )
    .await;
    let id = id_of(&created);
    for (client, action) in [
        (
            &owner,
            json!({ "type": "updateAutomation", "automationId": id,
            "automation": door_opens_light_on(&devices, "Audited too") }),
        ),
        (
            &member,
            json!({ "type": "setAutomationEnabled", "automationId": id, "enabled": false }),
        ),
        (
            &owner,
            json!({ "type": "setAutomationEnabled", "automationId": id, "enabled": true }),
        ),
        (
            &member,
            json!({ "type": "deleteAutomation", "automationId": id }),
        ),
        // Refused: nothing to audit.
        (
            &member,
            json!({ "type": "deleteAutomation", "automationId": id }),
        ),
    ] {
        home.ask(client, action).await;
    }

    // Newest first: this household's changes, then its pairings.
    let records = home.audit_records().await;
    let ours: Vec<(&str, &str, &str, &str)> = records
        .iter()
        .take_while(|record| record["kind"] != "access_client_paired")
        .map(|record| {
            (
                record["kind"].as_str().unwrap(),
                record["actorUserId"].as_str().unwrap(),
                record["detail"]["action"].as_str().unwrap(),
                record["detail"]["automationId"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        ours,
        [
            ("automation_change", "member-1", "deleted", id.as_str()),
            ("automation_change", "owner-1", "enabled", id.as_str()),
            ("automation_change", "member-1", "disabled", id.as_str()),
            ("automation_change", "owner-1", "edited", id.as_str()),
            ("automation_change", "member-1", "created", id.as_str()),
        ],
        "{records:#?}"
    );
}

async fn summaries(home: &Home, client: &Client) -> Vec<Value> {
    let listed = home.ask(client, json!({ "type": "listAutomations" })).await;
    body_of(listed, "automations")["automations"]
        .as_array()
        .unwrap()
        .clone()
}

fn named<'a>(summaries: &'a [Value], name: &str) -> &'a Value {
    summaries
        .iter()
        .find(|summary| summary["name"] == name)
        .unwrap_or_else(|| panic!("no {name} in {summaries:#?}"))
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_keeps_the_automations_but_not_their_runs_and_flags_missing_devices() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let devices = devices(&home).await;
    let lamp = device(&home, "0xa416000000000004", "Old lamp", DeviceType::Light).await;
    let porch = create(
        &home,
        "relay",
        &member,
        door_opens_light_on(&devices, "Porch"),
    )
    .await;
    let mut lamp_rule = door_opens_light_on(&devices, "Lamp");
    lamp_rule["actions"][0]["deviceId"] = json!(lamp);
    let lamp_rule = create(&home, "relay", &member, lamp_rule).await;
    nemu_home::test_support::record_skipped_automation_run(
        &home.state.db,
        id_of(&porch).parse().unwrap(),
    )
    .await;
    assert!(named(&summaries(&home, &owner).await, "Porch")["lastRun"].is_object());

    let backup = home
        .ask_over_relay(&owner, json!({ "type": "exportHistoryBackup" }))
        .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");
    // The lamp leaves before the backup is restored.
    home.state
        .registry
        .mark_left(&home.state, Protocol::Zigbee, "0xa416000000000004")
        .await
        .unwrap();

    let new_hardware = std::sync::Arc::new(nemu_home::test_support::FakeHost::new(
        super::system_status_tests::healthy_host(),
    ));
    let restored_on = home.moved_to_new_hardware(new_hardware);
    nemu_home::test_support::clear_automations(&restored_on.state.db).await;
    assert!(summaries(&restored_on, &owner).await.is_empty());
    let import = json!({ "type": "importHistoryBackup", "archive": backup["archive"] });
    let restored = restored_on.ask_over_relay(&owner, import.clone()).await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");

    let after = summaries(&restored_on, &owner).await;
    assert_eq!(after.len(), 2, "{after:#?}");
    let restored_porch = named(&after, "Porch");
    assert_eq!(restored_porch["id"], porch["id"]);
    assert_eq!(
        restored_porch["lastRun"],
        Value::Null,
        "runs are not in the backup"
    );
    assert_eq!(restored_porch["needsAttention"], Value::Null);
    let read = restored_on
        .ask(
            &owner,
            json!({ "type": "getAutomation", "automationId": porch["id"] }),
        )
        .await;
    let read = body_of(read, "automation")["automation"].clone();
    for key in [
        "createdBy",
        "lastEditedBy",
        "createdAt",
        "updatedAt",
        "triggers",
        "actions",
    ] {
        assert_eq!(read[key], porch[key], "{key}");
    }
    assert_eq!(
        named(&after, "Lamp")["needsAttention"],
        json!({ "reason": "deviceRemoved",
            "devices": [{ "deviceId": lamp, "deviceName": "Old lamp" }] })
    );

    // An Automation the Home already has wins over the backup's copy.
    let mut renamed = door_opens_light_on(&devices, "Porch, renamed");
    renamed["triggers"][0]["id"] = porch["triggers"][0]["id"].clone();
    home.ask(
        &owner,
        json!({ "type": "updateAutomation", "automationId": porch["id"], "automation": renamed }),
    )
    .await;
    let again = restored_on.ask_over_relay(&owner, import).await;
    assert_eq!(again["type"], "historyBackupRestored", "{again}");
    let after = summaries(&restored_on, &owner).await;
    assert_eq!(after.len(), 2, "{after:#?}");
    named(&after, "Porch, renamed");

    // Saving a valid Automation clears what needed attention.
    let fixed = home
        .ask(
            &member,
            json!({ "type": "updateAutomation", "automationId": lamp_rule["id"],
                "automation": door_opens_light_on(&devices, "Lamp") }),
        )
        .await;
    assert_eq!(
        body_of(fixed, "automation")["automation"]["needsAttention"],
        Value::Null
    );
}

/// NEM-426: each outlet of a strip is a state field an Automation watches
/// and sets, one outlet per action so each action stays one Command.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_automation_watches_and_switches_each_outlet_of_a_strip() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, member, .. } = household().await;
    let devices = devices(&home).await;
    let strip = device(&home, "0xa416000000000005", "Desk strip", DeviceType::Strip).await;
    report(
        &home,
        strip,
        json!({ "outlets": [
            { "id": "1", "name": "Lamp", "state": "OFF" },
            { "id": "2", "name": "Kettle", "state": "OFF" },
        ] }),
    )
    .await;
    let base = door_opens_light_on(&devices, "Desk");
    let with = |change: &dyn Fn(&mut Value)| {
        let mut automation = base.clone();
        change(&mut automation);
        automation
    };

    let saved = create(
        &home,
        "relay",
        &member,
        with(&|a| {
            a["triggers"][0] = json!({ "kind": "state", "deviceId": strip,
                "field": "outlet_1", "match": { "kind": "equals", "value": "ON" } });
            a["actions"][0] = json!({ "deviceId": strip, "payload": { "outlet_2": "ON" } });
        }),
    )
    .await;
    assert_eq!(saved["actions"][0]["payload"], json!({ "outlet_2": "ON" }));

    for payload in [
        json!({ "outlet_1": "ON", "outlet_2": "ON" }),
        json!({ "outlet_1": "ON", "state": "OFF" }),
    ] {
        let error = refusal(
            &home,
            &member,
            with(&|a| a["actions"][0] = json!({ "deviceId": strip, "payload": payload })),
        )
        .await;
        assert_eq!(error["code"], "automation_invalid", "{payload}: {error}");
    }
    let error = refusal(
        &home,
        &member,
        with(&|a| a["actions"][0] = json!({ "deviceId": strip, "payload": { "outlet_3": "ON" } })),
    )
    .await;
    assert_eq!(error["code"], "field_not_settable", "{error}");
}

/// The `automationChanged` pushes waiting on `events`, as (id, change).
fn automation_pushes(
    events: &mut tokio::sync::broadcast::Receiver<nemu_home::events::DeviceEvent>,
) -> Vec<(String, String)> {
    let mut pushes = Vec::new();
    while let Ok(event) = events.try_recv() {
        let event = serde_json::to_value(event).unwrap();
        if event["type"] == "automationChanged" {
            pushes.push((
                event["automationId"].as_str().unwrap().to_owned(),
                event["change"].as_str().unwrap().to_owned(),
            ));
        }
    }
    pushes
}

/// NEM-436: open clients hear about each Automation a restore adds, and a
/// restore never takes the Home past 200 Automations.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_announces_each_automation_it_adds_and_stops_at_the_limit() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    let devices = devices(&home).await;
    let porch = create(
        &home,
        "relay",
        &owner,
        door_opens_light_on(&devices, "Porch"),
    )
    .await;
    let hall = create(
        &home,
        "relay",
        &owner,
        door_opens_light_on(&devices, "Hall"),
    )
    .await;
    let backup = home
        .ask_over_relay(&owner, json!({ "type": "exportHistoryBackup" }))
        .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");
    let import = json!({ "type": "importHistoryBackup", "archive": backup["archive"] });

    // With room for both, each is announced once.
    nemu_home::test_support::clear_automations(&home.state.db).await;
    let mut events = home.state.events.subscribe();
    let restored = home.ask_over_relay(&owner, import.clone()).await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");
    assert_eq!(restored["automationsNotRestored"], json!([]), "{restored}");
    let mut pushes = automation_pushes(&mut events);
    pushes.sort();
    let mut expected = vec![
        (id_of(&porch), "created".to_owned()),
        (id_of(&hall), "created".to_owned()),
    ];
    expected.sort();
    assert_eq!(pushes, expected);

    // A restore that adds nothing announces nothing.
    let again = home.ask_over_relay(&owner, import.clone()).await;
    assert_eq!(again["type"], "historyBackupRestored", "{again}");
    assert_eq!(automation_pushes(&mut events), []);

    // With room for one, the older one is restored and the other reported.
    nemu_home::test_support::clear_automations(&home.state.db).await;
    for n in 0..199 {
        let filler = door_opens_light_on(&devices, &format!("Filler {n}"));
        create(&home, "local link", &owner, filler).await;
    }
    let mut events = home.state.events.subscribe();
    let restored = home.ask_over_relay(&owner, import).await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");
    assert_eq!(
        restored["automationsNotRestored"],
        json!([{ "automationId": hall["id"], "name": "Hall" }]),
        "{restored}"
    );
    assert_eq!(
        automation_pushes(&mut events),
        [(id_of(&porch), "created".to_owned())]
    );
    let after = summaries(&home, &owner).await;
    assert_eq!(after.len(), 200);
    named(&after, "Porch");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_membership_reads_what_each_device_reports_and_accepts_on_either_path() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household { home, member, .. } = household().await;
        let devices = devices(&home).await;
        report(
            &home,
            devices.light,
            json!({ "state": "ON", "brightness": 80 }),
        )
        .await;

        let reply = ask(
            &home,
            name,
            &member,
            json!({ "type": "listDeviceStateFields" }),
        )
        .await;
        let listed = body_of(reply, "deviceStateFields")["devices"].clone();
        let of = |id: Uuid| {
            listed
                .as_array()
                .unwrap()
                .iter()
                .find(|device| device["deviceId"] == json!(id))
                .unwrap_or_else(|| panic!("{id} in {listed}"))["fields"]
                .clone()
        };
        assert_eq!(
            of(devices.light),
            json!([
                { "name": "state", "observable": true, "settable": true,
                  "value": { "kind": "enum", "values": ["ON", "OFF"] } },
                { "name": "brightness", "observable": true, "settable": true,
                  "value": { "kind": "numeric", "range": { "min": 0, "max": 254 } } },
            ]),
            "{name}"
        );
        assert_eq!(
            of(devices.door),
            json!([{ "name": "contact", "observable": true, "settable": false,
                "value": { "kind": "boolean" } }]),
            "{name}"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_thermostat_action_is_refused_outside_the_setpoints_and_modes_it_reports() {
    use nemu_home::devices::{DeviceDescriptor, DeviceLimits, ValueRange};

    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, member, .. } = household().await;
    let devices = devices(&home).await;
    // Its bridge's inventory names the thermostat's limits (NEM-442), and
    // still lists the door and light.
    let descriptor = |external_id: &str, name: &str, device_type, limits| DeviceDescriptor {
        external_id: external_id.into(),
        friendly_name: name.into(),
        device_type,
        model: None,
        limits,
    };
    let thermostat_limits = DeviceLimits {
        occupied_heating_setpoint: Some(ValueRange { min: 5, max: 30 }),
        system_modes: Some(vec!["off".into(), "heat".into()]),
        ..DeviceLimits::default()
    };
    home.state
        .registry
        .sync_from_bridge(
            &home.state,
            Protocol::Zigbee,
            &[
                descriptor(
                    "0xa416000000000001",
                    "Porch light",
                    DeviceType::Light,
                    DeviceLimits::default(),
                ),
                descriptor(
                    "0xa416000000000002",
                    "Front door",
                    DeviceType::Contact,
                    DeviceLimits::default(),
                ),
                descriptor(
                    "0xa416000000000003",
                    "Hall thermostat",
                    DeviceType::Climate,
                    thermostat_limits,
                ),
            ],
        )
        .await
        .unwrap();
    let thermostat = home
        .state
        .registry
        .list()
        .await
        .into_iter()
        .find(|device| device.external_id == "0xa416000000000003")
        .unwrap()
        .id;
    report(
        &home,
        thermostat,
        json!({ "local_temperature": 18.5, "occupied_heating_setpoint": 20, "system_mode": "off" }),
    )
    .await;
    let heat_to = |payload: Value| {
        let mut automation = door_opens_light_on(&devices, "Heat when the door opens");
        automation["actions"][0] = json!({ "deviceId": thermostat, "payload": payload });
        automation
    };

    for payload in [
        json!({ "occupied_heating_setpoint": 31 }),
        json!({ "occupied_heating_setpoint": 4.5 }),
        json!({ "system_mode": "cool" }),
    ] {
        let error = refusal(&home, &member, heat_to(payload.clone())).await;
        assert_eq!(error["code"], "value_not_allowed", "{payload}: {error}");
    }
    let saved = create(
        &home,
        "relay",
        &member,
        heat_to(json!({ "occupied_heating_setpoint": 21.5, "system_mode": "heat" })),
    )
    .await;
    assert_eq!(
        saved["actions"][0]["payload"],
        json!({ "occupied_heating_setpoint": 21.5, "system_mode": "heat" })
    );

    // Its own reading and mode trigger an Automation.
    let mut cold = heat_to(json!({ "system_mode": "heat" }));
    cold["triggers"][0] = json!({ "kind": "state", "deviceId": thermostat,
        "field": "local_temperature", "match": { "kind": "below", "threshold": 17 } });
    cold["conditions"] = json!([{ "kind": "state", "deviceId": thermostat,
        "field": "system_mode", "match": { "kind": "equals", "value": "off" } }]);
    create(&home, "local link", &member, cold).await;
}

/// Story 46: a Device its bridge's inventory no longer lists becomes a
/// tombstone, and the Automations naming it need attention, as when it
/// leaves on its own.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_device_missing_from_its_bridge_inventory_flags_the_automations_naming_it() {
    use nemu_home::devices::{DeviceDescriptor, DeviceLimits};

    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    let devices = devices(&home).await;
    create(
        &home,
        "local link",
        &owner,
        door_opens_light_on(&devices, "Porch"),
    )
    .await;

    // The bridge's inventory now lists only the door.
    home.state
        .registry
        .sync_from_bridge(
            &home.state,
            Protocol::Zigbee,
            &[DeviceDescriptor {
                external_id: "0xa416000000000002".into(),
                friendly_name: "Front door".into(),
                device_type: DeviceType::Contact,
                model: None,
                limits: DeviceLimits::default(),
            }],
        )
        .await
        .unwrap();

    assert!(home.state.registry.get(devices.light).await.is_none());
    assert_eq!(
        named(&summaries(&home, &owner).await, "Porch")["needsAttention"],
        json!({ "reason": "deviceRemoved",
            "devices": [{ "deviceId": devices.light, "deviceName": "Porch light" }] })
    );
}
