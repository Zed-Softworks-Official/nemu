use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{TimeDelta, Utc};
use nemu_home::test_support::RecordingPublisher;
use nemu_home::update_window::tell_updater;
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UPDATER_UNAVAILABLE, UpdaterControl, UpdaterLinkAnswer,
};
use serde_json::{Value, json};

use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};
use nemu_relay::handler::RequestPath;

#[derive(Default)]
struct WindowUpdater {
    unreachable: AtomicBool,
    told: Mutex<Vec<String>>,
}

impl WindowUpdater {
    fn told(&self) -> Vec<String> {
        std::mem::take(&mut self.told.lock().unwrap())
    }
}

impl UpdaterControl for WindowUpdater {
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
    fn set_update_window(&self, start: &str, end: &str, timezone: &str) -> Result<(), String> {
        if self.unreachable.load(Ordering::SeqCst) {
            return Err(UPDATER_UNAVAILABLE.into());
        }
        let told = format!("{start} {end} {timezone}");
        self.told.lock().unwrap().push(told);
        Ok(())
    }
}

async fn household_with_updater() -> (Household, Arc<WindowUpdater>) {
    let updater = Arc::new(WindowUpdater::default());
    let mut household = household().await;
    household.home.state.updater = updater.clone();
    household.home = household.home.rebuilt();
    (household, updater)
}

fn set(start: &str, end: &str) -> Value {
    json!({ "type": "setUpdateWindow", "start": start, "end": end })
}

async fn window_read_by(home: &Home, path: RequestPath, client: &Client) -> Value {
    let read = json!({ "type": "getUpdateWindow" });
    body_of(home.ask_on(path, client, read).await, "updateWindow")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_sets_the_update_window_and_every_membership_reads_it_on_either_path() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for over_relay in [false, true] {
        let (household, updater) = household_with_updater().await;
        let Household {
            home,
            owner,
            member,
            ..
        } = household;
        let path = || match over_relay {
            true => RequestPath::RELAY,
            false => home.link(),
        };
        assert_eq!(
            window_read_by(&home, path(), &member).await,
            json!({ "start": "03:00", "end": "05:00" })
        );

        let changed = home.ask_on(path(), &owner, set("23:30", "01:00")).await;

        let expected = json!({ "start": "23:30", "end": "01:00" });
        assert_eq!(body_of(changed, "updateWindow"), expected);
        assert_eq!(window_read_by(&home, path(), &member).await, expected);
        assert_eq!(updater.told(), ["23:30 01:00 UTC"]);
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_or_an_unusable_window_changes_nothing() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = household_with_updater().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household;
    for path in [home.link(), RequestPath::RELAY] {
        let refused = home.ask_on(path, &member, set("01:00", "02:00")).await;
        assert_eq!(code(&refused), "owner_required", "{refused}");
    }
    for (start, end, reason) in [
        ("1 am", "02:00", "invalid_update_window_time"),
        ("01:00", "01:45", "update_window_too_short"),
        ("01:00", "01:00", "update_window_too_short"),
    ] {
        let refused = home.ask(&owner, set(start, end)).await;
        assert_eq!(code(&refused), reason, "{refused}");
    }

    assert_eq!(
        window_read_by(&home, home.link(), &owner).await,
        json!({ "start": "03:00", "end": "05:00" })
    );
    assert_eq!(updater.told(), Vec::<String>::new());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn each_change_to_the_update_window_is_audited_once_with_its_owner() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    for (start, end) in [("03:00", "05:00"), ("01:00", "02:30"), ("01:00", "02:30")] {
        home.ask(&owner, set(start, end)).await;
    }

    let records = home.audit_records().await;
    let ours: Vec<&Value> = records
        .iter()
        .take_while(|record| record["kind"] != "access_client_paired")
        .collect();
    assert_eq!(
        ours,
        [&json!({
            "kind": "update_window_change",
            "actorUserId": "owner-1",
            "summary": "Update window set to 01:00 to 02:30",
            "detail": { "start": "01:00", "end": "02:30" },
        })]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_update_window_follows_the_home_timezone() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = household_with_updater().await;
    let Household { home, owner, .. } = household;
    let timezone = |name: &str| json!({ "type": "setHomeTimezone", "timezone": name });

    home.ask(&owner, timezone("Europe/London")).await;
    assert_eq!(updater.told(), ["03:00 05:00 Europe/London"]);

    home.ask(&owner, timezone("Asia/Tokyo")).await;
    assert_eq!(updater.told(), ["03:00 05:00 Europe/London"]);
    let after_midnight = Utc::now() + TimeDelta::days(2);
    tell_updater(&home.state, after_midnight).await.unwrap();
    assert_eq!(updater.told(), ["03:00 05:00 Asia/Tokyo"]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_updater_that_was_unreachable_gets_the_saved_window_later() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = household_with_updater().await;
    let Household { home, owner, .. } = household;
    updater.unreachable.store(true, Ordering::SeqCst);

    let changed = home.ask(&owner, set("01:00", "02:30")).await;

    let expected = json!({ "start": "01:00", "end": "02:30" });
    assert_eq!(body_of(changed, "updateWindow"), expected);
    assert_eq!(window_read_by(&home, home.link(), &owner).await, expected);
    assert_eq!(
        tell_updater(&home.state, Utc::now()).await,
        Err(UPDATER_UNAVAILABLE.to_string())
    );

    updater.unreachable.store(false, Ordering::SeqCst);
    tell_updater(&home.state, Utc::now()).await.unwrap();

    assert_eq!(updater.told(), ["01:00 02:30 UTC"]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn core_tells_the_updater_the_window_when_it_starts() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = household_with_updater().await;

    crate::retention::spawn(household.home.state.clone());

    let told = async {
        loop {
            let told = updater.told();
            if !told.is_empty() {
                return told;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let told = tokio::time::timeout(Duration::from_secs(10), told).await;
    assert_eq!(told.expect("the Updater is told"), ["03:00 05:00 UTC"]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_public_health_probe_says_while_zigbee_devices_may_join() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    household.home.state.commands = Arc::new(RecordingPublisher::default());
    household.home = household.home.rebuilt();
    let Household { home, member, .. } = household;

    for (seconds, commissioning) in [(60, true), (0, false)] {
        let join = json!({ "type": "permitJoin", "seconds": seconds });
        let answer = home.ask(&member, join).await;
        assert_eq!(answer["type"], "permitJoin", "{answer}");

        let (_, health) = home.call("GET", "/api/health").await;
        assert_eq!(health["commissioning"], commissioning, "{health}");
    }
}
