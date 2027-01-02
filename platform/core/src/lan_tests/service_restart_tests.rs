use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Duration, Utc};
use nemu_home::cache::CacheKey;
use nemu_home::devices::Protocol;
use nemu_home::restarter_control::{
    LatestRestart, RestartAccepted, RestartOutcome, RestartRefusal, RestartTrigger,
    RestarterControl, ServiceRestarts,
};
use nemu_home::system::Service;
use nemu_home::test_support::{MemoryCache, cache_over, execute_sql};
use serde_json::{Value, json};

use super::fixture::{Client, body_of, code};
use super::home_backup_tests::with_archiver;
use super::system_status_tests::{Household, household, service, status_with};
use crate::valkey_cache::ValkeyCache;

#[derive(Default)]
pub(super) struct FakeRestarter {
    silent: Mutex<bool>,
    refusal: Mutex<Option<RestartRefusal>>,
    asked: Mutex<Vec<Service>>,
    restarts: Mutex<HashMap<Service, ServiceRestarts>>,
}

impl RestarterControl for FakeRestarter {
    fn answers(&self) -> bool {
        !*self.silent.lock().unwrap()
    }

    fn restart(&self, service: Service) -> Result<RestartAccepted, RestartRefusal> {
        if let Some(refusal) = self.refusal.lock().unwrap().clone() {
            return Err(refusal);
        }
        self.asked.lock().unwrap().push(service);
        let mut restarts = self.restarts.lock().unwrap();
        if restarts
            .get(&service)
            .is_some_and(|restarts| restarts.latest.outcome == RestartOutcome::Running)
        {
            return Ok(RestartAccepted::Joined);
        }
        restarts.insert(service, by_an_owner(Utc::now(), RestartOutcome::Running));
        Ok(RestartAccepted::Started)
    }

    fn service_restarts(&self) -> HashMap<Service, ServiceRestarts> {
        self.restarts.lock().unwrap().clone()
    }
}

impl FakeRestarter {
    pub(super) fn remember(&self, service: Service, restarts: ServiceRestarts) {
        self.restarts.lock().unwrap().insert(service, restarts);
    }
}

fn by_an_owner(started_at: DateTime<Utc>, outcome: RestartOutcome) -> ServiceRestarts {
    ServiceRestarts {
        latest: LatestRestart {
            trigger: RestartTrigger::Owner,
            started_at,
            outcome,
            finished_at: (outcome != RestartOutcome::Running)
                .then(|| started_at + Duration::seconds(5)),
        },
        gave_up: false,
    }
}

struct Restarts {
    household: Household,
    restarter: Arc<FakeRestarter>,
}

async fn restarts() -> Restarts {
    let mut household = household().await;
    let restarter = Arc::new(FakeRestarter::default());
    household.home.state.restarter = restarter.clone();
    household.home = household.home.rebuilt();
    Restarts {
        household,
        restarter,
    }
}

fn request(service: &str) -> Value {
    json!({ "type": "restartService", "service": service })
}

impl Restarts {
    async fn ask(&self, service: &str) -> Value {
        self.ask_as(&self.household.owner, service).await
    }

    async fn ask_as(&self, client: &Client, service: &str) -> Value {
        self.household.home.ask(client, request(service)).await
    }

    fn asked(&self) -> Vec<Service> {
        self.restarter.asked.lock().unwrap().clone()
    }

    fn remember(&self, service: Service, restarts: ServiceRestarts) {
        self.restarter.remember(service, restarts);
    }

    async fn records(&self) -> Vec<Value> {
        let mut records = self.household.home.audit_records().await;
        records.retain(|record| record["kind"] == "service_restart");
        records
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_restarts_a_down_service_and_the_restart_is_audited_with_their_account() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let before = restarts.records().await.len();

    let reply = restarts.ask("zigbee").await;

    assert_eq!(reply, json!({ "type": "restartService", "started": true }));
    assert_eq!(restarts.asked(), [Service::Zigbee]);
    let records = restarts.records().await;
    assert_eq!(records.len(), before + 1);
    assert_eq!(
        records[0],
        json!({
            "kind": "service_restart",
            "actorUserId": "owner-1",
            "summary": "restarted a Controller service",
            "detail": { "service": "zigbee" },
        })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_restarts_a_down_service_over_the_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;

    let reply = restarts
        .household
        .home
        .ask_over_relay(&restarts.household.owner, request("matter"))
        .await;

    assert_eq!(reply, json!({ "type": "restartService", "started": true }));
    assert_eq!(restarts.asked(), [Service::Matter]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_service_the_restarter_restarts_by_hand_can_be_asked_for_while_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut restarts = restarts().await;
    restarts.household.home.state.cache =
        cache_over(Arc::new(ValkeyCache::new("redis://127.0.0.1:1").unwrap()));
    restarts.household.home = restarts.household.home.rebuilt();

    for service in [
        "mqttBroker",
        "valkey",
        "zigbee",
        "matter",
        "updater",
        "logReader",
        "archiver",
    ] {
        let reply = restarts.ask(service).await;
        assert_eq!(reply["started"], true, "{service}: {reply}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_cannot_restart_a_service() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let before = restarts.records().await.len();

    let refused = restarts.ask_as(&restarts.household.member, "zigbee").await;

    assert_eq!(code(&refused), "owner_required", "{refused}");
    assert_eq!(restarts.asked(), []);
    assert_eq!(restarts.records().await.len(), before);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn core_refuses_services_nobody_restarts_by_hand() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;

    for service in [
        "core",
        "postgresql",
        "wifi",
        "restarter",
        "relayLink",
        "convexLink",
        "nginx",
        "",
    ] {
        let refused = restarts.ask(service).await;
        assert_eq!(code(&refused), "service_not_restartable", "{service}");
    }
    assert_eq!(restarts.asked(), []);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn core_refuses_a_service_that_is_up() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut restarts = restarts().await;
    restarts
        .household
        .home
        .state
        .health
        .set_bridge(Protocol::Zigbee, true);
    restarts.household.home = with_archiver(restarts.household.home).0;

    for service in ["zigbee", "archiver"] {
        let refused = restarts.ask(service).await;
        assert_eq!(code(&refused), "service_not_down", "{service}: {refused}");
    }
    assert_eq!(restarts.asked(), []);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restarter_that_does_not_answer_is_named_as_unavailable() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let before = restarts.records().await.len();
    *restarts.restarter.silent.lock().unwrap() = true;

    let refused = restarts.ask("zigbee").await;

    assert_eq!(code(&refused), "restarter_unavailable", "{refused}");
    assert_eq!(restarts.asked(), []);
    assert_eq!(restarts.records().await.len(), before);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restart_the_restarter_refuses_says_why_and_leaves_no_audit_record() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let before = restarts.records().await.len();

    for (refusal, expected) in [
        (RestartRefusal::Unavailable, "restarter_unavailable"),
        (RestartRefusal::UpdateRunning, "update_running"),
        (RestartRefusal::OsUpdateRunning, "os_update_running"),
        (RestartRefusal::BackupRunning, "backup_running"),
        (RestartRefusal::RestoreRunning, "restore_running"),
        (RestartRefusal::InMaintenance, "maintenance"),
        (RestartRefusal::RestartRunning, "restart_running"),
        (RestartRefusal::Failed("no disk".into()), "restart_failed"),
    ] {
        *restarts.restarter.refusal.lock().unwrap() = Some(refusal);
        let refused = restarts.ask("zigbee").await;
        assert_eq!(code(&refused), expected, "{refused}");
    }
    assert_eq!(restarts.records().await.len(), before);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_second_request_joins_the_running_restart_and_is_not_audited_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let before = restarts.records().await.len();

    let first = restarts.ask("zigbee").await;
    let second = restarts.ask("zigbee").await;

    assert_eq!(first["started"], true, "{first}");
    assert_eq!(second, first);
    assert_eq!(restarts.records().await.len(), before + 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restart_that_cannot_be_audited_does_not_happen() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let pool = &restarts.household.home.state.db;
    execute_sql(
        pool,
        "ALTER TABLE audit_records ADD CONSTRAINT no_restarts \
         CHECK (kind <> 'service_restart') NOT VALID"
            .into(),
    )
    .await;

    let refused = restarts.ask("zigbee").await;
    execute_sql(
        pool,
        "ALTER TABLE audit_records DROP CONSTRAINT no_restarts".into(),
    )
    .await;

    assert_eq!(code(&refused), "internal_error", "{refused}");
    assert_eq!(restarts.asked(), []);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_a_down_service_core_restarts_by_hand_is_restartable() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    restarts
        .household
        .home
        .state
        .health
        .set_bridge(Protocol::Matter, true);

    let status = restarts.household.status().await;

    let restartable = status["services"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|report| report["restartable"] == true)
        .map(|report| report["service"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        restartable,
        ["mqttBroker", "zigbee", "updater", "logReader", "archiver"]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_membership_sees_the_latest_restart_of_each_service() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let household = &restarts.household;
    let started = household.home.state.system.now() - Duration::minutes(10);
    restarts.remember(
        Service::Zigbee,
        by_an_owner(started, RestartOutcome::Failed),
    );
    restarts.remember(
        Service::Matter,
        ServiceRestarts {
            latest: LatestRestart {
                trigger: RestartTrigger::Automatic,
                ..by_an_owner(started, RestartOutcome::Failed).latest
            },
            gave_up: true,
        },
    );

    for client in [&household.owner, &household.member] {
        let status = status_with(&household.home, client).await;
        let zigbee = service(&status, "zigbee");
        assert_eq!(
            zigbee["latestRestart"],
            json!({
                "trigger": "owner",
                "startedAt": started,
                "outcome": "failed",
                "finishedAt": started + Duration::seconds(5),
            })
        );
        assert_eq!(zigbee["gaveUp"], false);
        let matter = service(&status, "matter");
        assert_eq!(matter["latestRestart"]["trigger"], "automatic");
        assert_eq!(matter["gaveUp"], true);
        let core = service(&status, "core");
        assert_eq!(core["latestRestart"], Value::Null);
        assert_eq!(core["gaveUp"], false);
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restart_stays_running_until_core_sees_the_service_up_or_two_minutes_pass() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let home = &restarts.household.home.state;
    restarts.household.status().await;
    let started = home.system.now();
    restarts.remember(
        Service::Zigbee,
        by_an_owner(started, RestartOutcome::Worked),
    );
    let latest =
        || async { service(&restarts.household.status().await, "zigbee")["latestRestart"].clone() };

    let settling = latest().await;
    assert_eq!(settling["outcome"], "running");
    assert_eq!(settling["finishedAt"], Value::Null);

    home.health.set_bridge(Protocol::Zigbee, true);
    assert_eq!(latest().await["outcome"], "worked");

    home.system.advance(Duration::seconds(10));
    home.health.set_bridge(Protocol::Zigbee, false);
    assert_eq!(latest().await["outcome"], "worked");
    home.system.advance(Duration::minutes(2));
    assert_eq!(latest().await["outcome"], "worked");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restart_core_never_saw_the_service_come_up_from_did_not_help() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let system = &restarts.household.home.state.system;
    restarts.household.status().await;
    let started = system.now();
    restarts.remember(
        Service::Zigbee,
        by_an_owner(started, RestartOutcome::Worked),
    );

    system.advance(Duration::minutes(2));

    let status = restarts.household.status().await;
    let zigbee = service(&status, "zigbee");
    assert_eq!(zigbee["status"], "down");
    assert_eq!(zigbee["latestRestart"]["outcome"], "failed");
    assert_ne!(zigbee["latestRestart"]["finishedAt"], Value::Null);

    restarts
        .household
        .home
        .state
        .health
        .set_bridge(Protocol::Zigbee, true);
    let status = restarts.household.status().await;
    let zigbee = service(&status, "zigbee");
    assert_eq!(zigbee["status"], "up");
    assert_eq!(zigbee["latestRestart"]["outcome"], "failed");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_service_core_only_saw_go_down_after_the_restart_began_still_has_to_come_up() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;
    let home = &restarts.household.home.state;
    home.health.set_bridge(Protocol::Zigbee, true);
    restarts.household.status().await;
    home.system.advance(Duration::seconds(10));
    restarts.remember(
        Service::Zigbee,
        by_an_owner(home.system.now(), RestartOutcome::Worked),
    );
    home.health.set_bridge(Protocol::Zigbee, false);
    let outcome = || async {
        service(&restarts.household.status().await, "zigbee")["latestRestart"]["outcome"].clone()
    };

    assert_eq!(outcome().await, "running");
    home.system.advance(Duration::minutes(2));
    assert_eq!(outcome().await, "failed");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_cached_system_status_never_hides_a_restart_or_how_it_ended() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut restarts = restarts().await;
    restarts.household.home.state.cache = cache_over(Arc::new(MemoryCache::default()));
    restarts.household.home = restarts.household.home.rebuilt();
    let outcome = || async {
        service(&restarts.household.status().await, "zigbee")["latestRestart"]["outcome"].clone()
    };
    restarts
        .household
        .home
        .state
        .cache
        .forget(CacheKey::system_status())
        .await;
    assert_eq!(outcome().await, Value::Null);

    restarts.ask("zigbee").await;
    assert_eq!(outcome().await, "running");

    restarts.remember(
        Service::Zigbee,
        by_an_owner(Utc::now() - Duration::minutes(5), RestartOutcome::Failed),
    );
    assert_eq!(outcome().await, "failed");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn system_status_loads_and_offers_the_updater_while_the_updater_is_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let restarts = restarts().await;

    let status = body_of(
        restarts
            .household
            .home
            .ask(
                &restarts.household.owner,
                json!({ "type": "getSystemStatus" }),
            )
            .await,
        "systemStatus",
    );

    let updater = service(&status, "updater");
    assert_eq!(updater["status"], "down");
    assert_eq!(updater["restartable"], true);
    assert_eq!(restarts.ask("updater").await["started"], true);
}
