//! NEM-415: the Home timezone and the Home location, set by Owners and read
//! by every Membership, through Core's sealed request handler on a Local link
//! and over the Relay.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use chrono::{DateTime, Timelike, Utc};
use chrono_tz::Tz;
use serde_json::{Value, json};

use nemu_home::events::DeviceEvent;

use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};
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

fn instant(value: &Value) -> DateTime<Utc> {
    value
        .as_str()
        .unwrap_or_else(|| panic!("an instant: {value}"))
        .parse()
        .unwrap()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_sets_the_home_timezone_and_every_membership_reads_it_on_either_path() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household {
            home,
            owner,
            member,
            ..
        } = household().await;

        let unset = ask(&home, name, &member, json!({ "type": "getHomeTimezone" })).await;
        assert_eq!(
            body_of(unset, "homeTimezone"),
            json!({ "timezone": null, "next": null }),
            "{name}"
        );

        // The first timezone applies at once: there is no earlier period.
        let first = ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
        )
        .await;
        let expected = json!({ "timezone": "Europe/London", "next": null });
        assert_eq!(body_of(first, "homeTimezone"), expected, "{name}");
        let read = ask(&home, name, &member, json!({ "type": "getHomeTimezone" })).await;
        assert_eq!(body_of(read, "homeTimezone"), expected, "{name}");

        // A change waits for the next midnight in the new timezone.
        let before = Utc::now();
        let changed = ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeTimezone", "timezone": "Asia/Tokyo" }),
        )
        .await;
        let changed = body_of(changed, "homeTimezone");
        assert_eq!(changed["timezone"], "Europe/London", "{name}: {changed}");
        assert_eq!(changed["next"]["timezone"], "Asia/Tokyo", "{name}");
        let effective = instant(&changed["next"]["effectiveFrom"]);
        assert!(effective > before, "{name}: {effective}");
        assert!(effective <= before + chrono::Duration::days(1), "{name}");
        let tokyo: Tz = "Asia/Tokyo".parse().unwrap();
        let local = effective.with_timezone(&tokyo);
        assert_eq!((local.hour(), local.minute(), local.second()), (0, 0, 0));

        let read = ask(&home, name, &member, json!({ "type": "getHomeTimezone" })).await;
        assert_eq!(body_of(read, "homeTimezone"), changed, "{name}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_reads_the_home_location_but_only_an_owner_sets_it_rounded() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household {
            home,
            owner,
            member,
            ..
        } = household().await;
        let unset = ask(&home, name, &member, json!({ "type": "getHomeLocation" })).await;
        assert_eq!(
            body_of(unset, "homeLocation"),
            json!({ "location": null }),
            "{name}"
        );

        let set = ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeLocation", "latitude": 51.507_351, "longitude": -0.127_758 }),
        )
        .await;
        let rounded = json!({ "location": { "latitude": 51.51, "longitude": -0.13 } });
        assert_eq!(body_of(set, "homeLocation"), rounded, "{name}");
        let read = ask(&home, name, &member, json!({ "type": "getHomeLocation" })).await;
        assert_eq!(body_of(read, "homeLocation"), rounded, "{name}");

        let refused = ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeLocation", "latitude": 91.0, "longitude": 0.0 }),
        )
        .await;
        assert_eq!(code(&refused), "invalid_location", "{name}: {refused}");

        let cleared = ask(&home, name, &owner, json!({ "type": "clearHomeLocation" })).await;
        assert_eq!(
            body_of(cleared, "homeLocation"),
            json!({ "location": null }),
            "{name}"
        );
        let read = ask(&home, name, &member, json!({ "type": "getHomeLocation" })).await;
        assert_eq!(
            body_of(read, "homeLocation"),
            json!({ "location": null }),
            "{name}"
        );
        // Clearing again changes nothing and still answers.
        let again = ask(&home, name, &owner, json!({ "type": "clearHomeLocation" })).await;
        assert_eq!(
            body_of(again, "homeLocation"),
            json!({ "location": null }),
            "{name}"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_is_refused_every_home_timezone_and_location_write() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household {
            home,
            owner,
            member,
            ..
        } = household().await;
        ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeTimezone", "timezone": "Europe/Paris" }),
        )
        .await;
        ask(
            &home,
            name,
            &owner,
            json!({ "type": "setHomeLocation", "latitude": 48.86, "longitude": 2.35 }),
        )
        .await;

        for write in [
            json!({ "type": "setHomeTimezone", "timezone": "Asia/Tokyo" }),
            json!({ "type": "setHomeLocation", "latitude": 1.0, "longitude": 2.0 }),
            json!({ "type": "clearHomeLocation" }),
        ] {
            let refused = ask(&home, name, &member, write.clone()).await;
            assert_eq!(
                code(&refused),
                "owner_required",
                "{name} {write}: {refused}"
            );
        }

        let timezone = ask(&home, name, &member, json!({ "type": "getHomeTimezone" })).await;
        assert_eq!(
            body_of(timezone, "homeTimezone"),
            json!({ "timezone": "Europe/Paris", "next": null }),
            "{name}"
        );
        let location = ask(&home, name, &member, json!({ "type": "getHomeLocation" })).await;
        assert_eq!(
            body_of(location, "homeLocation"),
            json!({ "location": { "latitude": 48.86, "longitude": 2.35 } }),
            "{name}"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unknown_timezone_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    for timezone in ["Mars/Olympus_Mons", ""] {
        let refused = home
            .ask(
                &owner,
                json!({ "type": "setHomeTimezone", "timezone": timezone }),
            )
            .await;
        assert_eq!(code(&refused), "invalid_timezone", "{timezone}: {refused}");
    }
    let read = home.ask(&owner, json!({ "type": "getHomeTimezone" })).await;
    assert_eq!(
        body_of(read, "homeTimezone"),
        json!({ "timezone": null, "next": null })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_write_returns_its_stored_reply_and_changes_nothing_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household { home, owner, .. } = household().await;
        let london = json!({ "type": "setHomeTimezone", "timezone": "Europe/London" });
        let first = home
            .ask_as(path(&home, name), &owner, "tz-1", london.clone())
            .await;
        let tokyo = json!({ "type": "setHomeTimezone", "timezone": "Asia/Tokyo" });
        let pending = ask(&home, name, &owner, tokyo).await;

        // The reply to the first write was lost; the client sends it again.
        let retried = home.ask_as(path(&home, name), &owner, "tz-1", london).await;
        assert_eq!(retried, first, "{name}");
        let read = ask(&home, name, &owner, json!({ "type": "getHomeTimezone" })).await;
        assert_eq!(read, pending, "{name}: the retry did not cancel the change");

        let somewhere = json!({ "type": "setHomeLocation", "latitude": 10.0, "longitude": 20.0 });
        let first = home
            .ask_as(path(&home, name), &owner, "loc-1", somewhere.clone())
            .await;
        ask(&home, name, &owner, json!({ "type": "clearHomeLocation" })).await;
        let retried = home
            .ask_as(path(&home, name), &owner, "loc-1", somewhere)
            .await;
        assert_eq!(retried, first, "{name}");
        let read = ask(&home, name, &owner, json!({ "type": "getHomeLocation" })).await;
        assert_eq!(
            body_of(read, "homeLocation"),
            json!({ "location": null }),
            "{name}"
        );

        let reused = home
            .ask_as(
                path(&home, name),
                &owner,
                "loc-1",
                json!({ "type": "clearHomeLocation" }),
            )
            .await;
        assert_eq!(code(&reused), "request_id_reused", "{name}: {reused}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_change_to_the_home_timezone_or_location_is_audited_with_its_owner() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;

    let sets = [
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
        // Unchanged: nothing to audit.
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
        json!({ "type": "setHomeLocation", "latitude": 51.5, "longitude": -0.1 }),
        json!({ "type": "setHomeLocation", "latitude": 51.6, "longitude": -0.1 }),
        json!({ "type": "clearHomeLocation" }),
        // Already clear: nothing to audit.
        json!({ "type": "clearHomeLocation" }),
    ];
    for action in sets {
        home.ask(&owner, action).await;
    }

    // Newest first: this household's changes, then its pairings.
    let records = home.audit_records().await;
    let ours: Vec<(&str, &str)> = records
        .iter()
        .take_while(|record| record["kind"] != "access_client_paired")
        .map(|record| {
            (
                record["kind"].as_str().unwrap(),
                record["actorUserId"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        ours,
        [
            ("home_location_change", "owner-1"),
            ("home_location_change", "owner-1"),
            ("home_location_change", "owner-1"),
            ("home_timezone_change", "owner-1"),
        ],
        "{records:#?}"
    );
    // The audit log keeps a year of records, so it never says where the
    // Home is: clearing the location withdraws it (story 54).
    let locations: Vec<(&Value, &Value)> = records
        .iter()
        .filter(|record| record["kind"] == "home_location_change")
        .take(3)
        .map(|record| (&record["summary"], &record["detail"]))
        .collect();
    assert_eq!(
        locations,
        [
            (
                &json!("Home location cleared"),
                &json!({ "action": "cleared" })
            ),
            (
                &json!("Home location changed"),
                &json!({ "action": "changed" })
            ),
            (&json!("Home location set"), &json!({ "action": "set" })),
        ],
        "{records:#?}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_restored_on_new_hardware_keeps_the_home_timezone_and_location() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    home.ask(
        &owner,
        json!({ "type": "setHomeTimezone", "timezone": "Australia/Sydney" }),
    )
    .await;
    home.ask(
        &owner,
        json!({ "type": "setHomeLocation", "latitude": -33.87, "longitude": 151.21 }),
    )
    .await;
    let timezone = home.ask(&owner, json!({ "type": "getHomeTimezone" })).await;
    let location = home.ask(&owner, json!({ "type": "getHomeLocation" })).await;
    let backup = home
        .ask_over_relay(&owner, json!({ "type": "exportHistoryBackup" }))
        .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");

    let new_hardware = Arc::new(nemu_home::test_support::FakeHost::new(
        super::system_status_tests::healthy_host(),
    ));
    let restored_on = home.moved_to_new_hardware(new_hardware);
    nemu_home::test_support::clear_home_timezone_and_location(&restored_on.state.db).await;
    let cleared = restored_on
        .ask(&owner, json!({ "type": "getHomeLocation" }))
        .await;
    assert_eq!(
        body_of(cleared, "homeLocation"),
        json!({ "location": null })
    );

    let restored = restored_on
        .ask_over_relay(
            &owner,
            json!({ "type": "importHistoryBackup", "archive": backup["archive"] }),
        )
        .await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");

    assert_eq!(
        restored_on
            .ask(&owner, json!({ "type": "getHomeTimezone" }))
            .await,
        timezone
    );
    assert_eq!(
        restored_on
            .ask(&owner, json!({ "type": "getHomeLocation" }))
            .await,
        location
    );
}

/// NEM-449: open clients re-read the Home timezone and location when a
/// restore changes them, and only then.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_that_changes_the_home_timezone_or_location_is_announced() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    home.ask(
        &owner,
        json!({ "type": "setHomeTimezone", "timezone": "Australia/Sydney" }),
    )
    .await;
    home.ask(
        &owner,
        json!({ "type": "setHomeLocation", "latitude": -33.87, "longitude": 151.21 }),
    )
    .await;
    let backup = home
        .ask_over_relay(&owner, json!({ "type": "exportHistoryBackup" }))
        .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");
    nemu_home::test_support::clear_home_timezone_and_location(&home.state.db).await;
    let import = json!({ "type": "importHistoryBackup", "archive": backup["archive"] });
    let home_settings_events = |events: &mut tokio::sync::broadcast::Receiver<DeviceEvent>| {
        sent_events(events)
            .into_iter()
            .filter(|kind| kind.starts_with("home"))
            .collect::<Vec<_>>()
    };

    let mut events = home.state.events.subscribe();
    let restored = home.ask_over_relay(&owner, import.clone()).await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");
    assert_eq!(
        home_settings_events(&mut events),
        ["homeTimezoneChanged", "homeLocationChanged"]
    );

    // Restoring the same backup again changes neither.
    let restored = home.ask_over_relay(&owner, import).await;
    assert_eq!(restored["type"], "historyBackupRestored", "{restored}");
    assert_eq!(home_settings_events(&mut events), Vec::<String>::new());
}

/// NEM-427: the backup and the Home both have an open timezone period, and
/// the database allows only one. The Home's own timezone was set on purpose,
/// so it stays.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_restored_into_a_home_with_its_own_timezone_keeps_the_home_timezone() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    home.ask(
        &owner,
        json!({ "type": "setHomeTimezone", "timezone": "Australia/Sydney" }),
    )
    .await;
    let backup = home
        .ask_over_relay(&owner, json!({ "type": "exportHistoryBackup" }))
        .await;
    assert_eq!(backup["type"], "historyBackup", "{backup}");

    // The Home starts over with another timezone, opened after the backup.
    nemu_home::test_support::clear_home_timezone_and_location(&home.state.db).await;
    home.ask(
        &owner,
        json!({ "type": "setHomeTimezone", "timezone": "Europe/Paris" }),
    )
    .await;
    let timezone = home.ask(&owner, json!({ "type": "getHomeTimezone" })).await;
    assert_eq!(
        body_of(timezone.clone(), "homeTimezone"),
        json!({ "timezone": "Europe/Paris", "next": null })
    );

    for attempt in ["first", "again"] {
        let restored = home
            .ask_over_relay(
                &owner,
                json!({ "type": "importHistoryBackup", "archive": backup["archive"] }),
            )
            .await;
        assert_eq!(
            restored["type"], "historyBackupRestored",
            "{attempt}: {restored}"
        );
        assert_eq!(
            home.ask(&owner, json!({ "type": "getHomeTimezone" })).await,
            timezone,
            "{attempt}"
        );
    }
}

/// The `type` of each Home event sent since `events` subscribed.
fn sent_events(events: &mut tokio::sync::broadcast::Receiver<DeviceEvent>) -> Vec<String> {
    std::iter::from_fn(|| events.try_recv().ok())
        .map(|event| {
            serde_json::to_value(event).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_home_timezone_or_location_change_is_announced_to_open_clients() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for name in PATHS {
        let Household {
            home,
            owner,
            member,
            ..
        } = household().await;
        let mut events = home.state.events.subscribe();
        let timezone = json!({ "type": "setHomeTimezone", "timezone": "Europe/London" });
        let location = json!({ "type": "setHomeLocation", "latitude": 51.5, "longitude": -0.1 });
        let clear = json!({ "type": "clearHomeLocation" });

        for refused in [&timezone, &location, &clear] {
            ask(&home, name, &member, refused.clone()).await;
        }
        assert_eq!(sent_events(&mut events), Vec::<String>::new(), "{name}");

        ask(&home, name, &owner, timezone.clone()).await;
        ask(&home, name, &owner, location.clone()).await;
        ask(&home, name, &owner, clear.clone()).await;
        assert_eq!(
            sent_events(&mut events),
            [
                "homeTimezoneChanged",
                "homeLocationChanged",
                "homeLocationChanged"
            ],
            "{name}"
        );

        // A write that changes nothing has nothing to announce.
        ask(&home, name, &owner, timezone).await;
        ask(&home, name, &owner, clear).await;
        assert_eq!(sent_events(&mut events), Vec::<String>::new(), "{name}");
    }
}
