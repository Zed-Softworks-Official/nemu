use std::sync::Arc;

use chrono::Duration;
use nemu_home::devices::Protocol;
use nemu_home::restarter_control::{
    LatestRestart, RestartOutcome, RestartTrigger, ServiceRestarts,
};
use nemu_home::system::Service;
use nemu_system::{Celsius, Memory};
use serde_json::{Value, json};

use super::canary_registration_tests::{Clouds, clouds, start_core};
use super::fake_convex::eventually;
use super::home_backup_tests::with_archiver;
use super::service_log_tests::FakeLogReader;
use super::service_restart_tests::FakeRestarter;
use super::system_status_tests::{GIB, Household, household};
use super::updates_tests::idle_updater;

struct Watched {
    household: Household,
    restarter: Arc<FakeRestarter>,
    clouds: Clouds,
}

async fn healthy_canary_home() -> Watched {
    let mut household = household().await;
    let restarter = Arc::new(FakeRestarter::default());
    let (mut home, _) = with_archiver(household.home);
    home.state.restarter = restarter.clone();
    home.state.updater = idle_updater();
    household.home = home.with_service_log(FakeLogReader::answering(&[], false));
    let health = &household.home.state.health;
    health.set_mqtt(true);
    health.set_bridge(Protocol::Zigbee, true);
    health.set_bridge(Protocol::Matter, true);

    let clouds = clouds(&household.home).await;
    let canary = start_core(&household.home, &clouds);
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;
    eventually("both registrations", || {
        clouds.production.registered() && clouds.canary.registered()
    })
    .await;
    std::mem::forget(canary);
    Watched {
        household,
        restarter,
        clouds,
    }
}

impl Watched {
    async fn run(&self, minutes: i32) {
        for _ in 0..minutes * 4 {
            self.household
                .home
                .state
                .system
                .advance(Duration::seconds(15));
            self.household.sample().await;
        }
    }

    async fn triggers(&self) -> Vec<Value> {
        let alerts = &self.household.home.state.system.alerts;
        eventually("every alert sent", || alerts.unsent().is_none()).await;
        assert_eq!(self.clouds.canary.health_alerts(), Vec::<Value>::new());
        self.clouds.production.health_alerts()
    }

    fn fill_memory(&self, percent: u64) {
        self.household.script(|script| {
            script.memory = Some(Memory {
                used_bytes: percent * GIB,
                total_bytes: 100 * GIB,
            });
        });
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_sustained_breach_and_its_recovery_each_reach_production_convex_once() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let watched = healthy_canary_home().await;
    watched.run(6).await;

    watched
        .household
        .script(|script| script.temperature = Some(Celsius(91.0)));
    watched.run(4).await;
    watched
        .household
        .script(|script| script.temperature = Some(Celsius(48.0)));
    watched.run(12).await;
    assert_eq!(watched.triggers().await, Vec::<Value>::new());

    watched.fill_memory(87);
    watched.run(30).await;
    let alert = json!({ "alertType": "health_warning" });
    assert_eq!(watched.triggers().await, std::slice::from_ref(&alert));

    watched.fill_memory(50);
    watched.run(9).await;
    assert_eq!(watched.triggers().await, std::slice::from_ref(&alert));
    watched.run(30).await;
    assert_eq!(
        watched.triggers().await,
        [alert, json!({ "alertType": "health_recovered" })]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_hung_service_alerts_only_once_the_restarter_gives_up() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let watched = healthy_canary_home().await;
    let health = &watched.household.home.state.health;
    let attempt = |gave_up| {
        watched.restarter.remember(
            Service::Zigbee,
            ServiceRestarts {
                latest: LatestRestart {
                    trigger: RestartTrigger::Automatic,
                    started_at: watched.household.home.state.system.now(),
                    outcome: RestartOutcome::Failed,
                    finished_at: None,
                },
                gave_up,
            },
        );
    };

    watched.run(1).await;
    health.set_bridge(Protocol::Zigbee, false);
    watched.run(5).await;
    attempt(false);
    watched.run(15).await;
    attempt(false);
    watched.run(45).await;
    assert_eq!(watched.triggers().await, Vec::<Value>::new());

    attempt(true);
    watched.run(60).await;
    assert_eq!(
        watched.triggers().await,
        [json!({ "alertType": "restarter_exhausted" })]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_alert_convex_refused_is_kept_for_the_next_try() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let watched = healthy_canary_home().await;
    let convex = &watched.clouds.production;
    convex.refuse_health_alerts(true);
    watched.fill_memory(96);
    watched.run(6).await;
    eventually("a refused alert", || {
        convex.calls("/controllers/health-alert") > 0
    })
    .await;

    let restarted = watched
        .household
        .home
        .restarted_on(watched.household.host.clone());

    assert_eq!(convex.health_alerts(), Vec::<Value>::new());
    assert!(restarted.state.system.alerts.unsent().is_some());
}
