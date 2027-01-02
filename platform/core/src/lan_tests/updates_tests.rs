use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use nemu_home::updater_control::{
    AvailableRelease, ReleaseChannel, ReleaseStatus, RollbackReason, StepProgress,
    SwitchChannelOutcome, Update, UpdateKind, UpdateResult, UpdateStep, UpdaterControl,
};
use serde_json::{Value, json};

use super::canary_registration_tests::{Clouds, clouds, owned_home, start_core};
use super::fake_convex::{FakeConvex, eventually};
use super::fixture::{Client, Home, body_of, code};
use super::system_status_tests::{Household, household};

struct ReportingUpdater {
    status: ReleaseStatus,
}

impl UpdaterControl for ReportingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Ok(self.status.clone())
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
        self.status.maintenance_mode
    }

    fn open_link(
        &self,
        _client: &str,
        _offer: &str,
    ) -> Result<nemu_home::updater_control::UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }
}

pub(super) fn idle_updater() -> Arc<dyn UpdaterControl> {
    Arc::new(ReportingUpdater { status: idle() })
}

fn idle() -> ReleaseStatus {
    ReleaseStatus {
        platform_version: "0.4.10".to_string(),
        channel: "stable".to_string(),
        newer_release_available: false,
        available_release: None,
        maintenance_mode: false,
        rollback_snapshot_available: true,
        rollback_stuck: false,
        update: None,
        last_update_result: None,
        os: None,
        canary_convex_site_url: None,
    }
}

async fn reporting(status: ReleaseStatus) -> Household {
    let mut household = household().await;
    household.home.state.updater = Arc::new(ReportingUpdater { status });
    household.home = household.home.rebuilt();
    household
}

async fn release_status(household: &Household, client: &Client) -> Value {
    body_of(
        household
            .home
            .ask(client, json!({ "type": "releaseStatus" }))
            .await,
        "releaseStatus",
    )
}

struct UnreachableManifestUpdater {
    local: ReleaseStatus,
}

impl UpdaterControl for UnreachableManifestUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err("the channel manifest did not download".to_string())
    }

    fn status_check(&self) -> Result<ReleaseStatus, String> {
        Ok(self.local.clone())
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
        self.local.maintenance_mode
    }

    fn open_link(
        &self,
        _client: &str,
        _offer: &str,
    ) -> Result<nemu_home::updater_control::UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_local_release_status_answers_without_the_channel_manifest() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    household.home.state.updater = Arc::new(UnreachableManifestUpdater {
        local: ReleaseStatus {
            channel: "canary".to_string(),
            last_update_result: Some(UpdateResult::Installed {
                platform_version: Some("0.4.10".to_string()),
            }),
            ..idle()
        },
    });
    household.home = household.home.rebuilt();
    let local = |client| {
        let home = &household.home;
        async move {
            body_of(
                home.ask(client, json!({ "type": "localReleaseStatus" }))
                    .await,
                "localReleaseStatus",
            )
        }
    };

    assert_eq!(
        local(&household.owner).await,
        json!({
            "platformVersion": "0.4.10",
            "channel": "canary",
            "maintenanceMode": false,
            "rollbackSnapshotAvailable": true,
            "rollbackStuck": false,
            "lastUpdateResult": { "outcome": "installed", "platformVersion": "0.4.10" },
        })
    );
    assert_eq!(
        local(&household.member).await,
        json!({
            "platformVersion": "0.4.10",
            "channel": "canary",
            "maintenanceMode": false,
            "rollbackSnapshotAvailable": true,
            "rollbackStuck": false,
            "lastUpdateResult": { "outcome": "installed" },
        })
    );
    let full = household
        .home
        .ask(&household.owner, json!({ "type": "releaseStatus" }))
        .await;
    assert_eq!(code(&full), "updater_unavailable", "{full}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_an_owner_reads_the_running_updates_versions_and_reason() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = reporting(ReleaseStatus {
        maintenance_mode: true,
        update: Some(Update {
            kind: UpdateKind::Rollback,
            steps: vec![UpdateStep::RollingBack, UpdateStep::CheckingHealth],
            step: UpdateStep::RollingBack,
            step_progress: StepProgress {
                done: 40,
                total: 100,
            },
            stuck: false,
            target_platform_version: Some("0.4.9".to_string()),
            previous_platform_version: Some("0.4.10".to_string()),
            reason: Some(RollbackReason::HealthCheckFailed),
        }),
        ..idle()
    })
    .await;
    let shared = json!({
        "platformVersion": "0.4.10",
        "channel": "stable",
        "newerReleaseAvailable": false,
        "availableRelease": null,
        "maintenanceMode": true,
        "rollbackSnapshotAvailable": true,
        "rollbackStuck": false,
    });

    let mut owner = shared.clone();
    owner["update"] = json!({
        "kind": "rollback",
        "steps": ["rollingBack", "checkingHealth"],
        "step": "rollingBack",
        "stepProgress": { "done": 40, "total": 100 },
        "stuck": false,
        "targetPlatformVersion": "0.4.9",
        "previousPlatformVersion": "0.4.10",
        "reason": "healthCheckFailed",
    });
    assert_eq!(release_status(&household, &household.owner).await, owner);

    let mut member = shared;
    member["update"] = json!({
        "kind": "rollback",
        "steps": ["rollingBack", "checkingHealth"],
        "step": "rollingBack",
        "stepProgress": { "done": 40, "total": 100 },
        "stuck": false,
    });
    assert_eq!(release_status(&household, &household.member).await, member);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_an_owner_reads_the_update_results_version_and_reason() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for (result, owner, member) in [
        (
            UpdateResult::RolledBack {
                reason: Some(RollbackReason::CommitFailed),
            },
            json!({ "outcome": "rolledBack", "reason": "commitFailed" }),
            json!({ "outcome": "rolledBack" }),
        ),
        (
            UpdateResult::Installed {
                platform_version: Some("0.4.10".to_string()),
            },
            json!({ "outcome": "installed", "platformVersion": "0.4.10" }),
            json!({ "outcome": "installed" }),
        ),
    ] {
        let household = reporting(ReleaseStatus {
            last_update_result: Some(result),
            ..idle()
        })
        .await;

        let read = release_status(&household, &household.owner).await;
        assert_eq!(read["lastUpdateResult"], owner);
        assert_eq!(read["platformVersion"], "0.4.10");
        let read = release_status(&household, &household.member).await;
        assert_eq!(read["lastUpdateResult"], member);
        assert_eq!(read["platformVersion"], "0.4.10");
    }
}

struct SwitchingUpdater {
    canary_convex_site_url: Option<String>,
    answer: Mutex<Answer>,
    channel: Mutex<String>,
    status_failures_left: Mutex<usize>,
    canary: FakeConvex,
    owner_membership_id: String,
    asked: Mutex<Vec<(String, bool)>>,
    gate: Option<Gate>,
}

impl SwitchingUpdater {
    fn asked(&self) -> Vec<(String, bool)> {
        self.asked.lock().unwrap().clone()
    }

    fn answer_from_now_on(&self, answer: Answer) {
        *self.answer.lock().unwrap() = answer;
    }

    fn now_on(&self, channel: &str) {
        *self.channel.lock().unwrap() = channel.to_string();
    }

    fn pass_gate(&self, call: &str) -> Result<(), String> {
        self.gate.as_ref().map_or(Ok(()), |gate| gate.pass(call))
    }
}

struct Gate {
    reached: tokio::sync::mpsc::UnboundedSender<String>,
    let_through: Mutex<mpsc::Receiver<()>>,
}

impl Gate {
    fn pass(&self, call: &str) -> Result<(), String> {
        self.reached.send(call.to_string()).unwrap();
        self.let_through
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| format!("{call} was never let through"))
    }
}

struct GateKeeper {
    reached: tokio::sync::mpsc::UnboundedReceiver<String>,
    let_through: mpsc::Sender<()>,
}

fn gate() -> (Gate, GateKeeper) {
    let (reached, reached_rx) = tokio::sync::mpsc::unbounded_channel();
    let (let_through, let_through_rx) = mpsc::channel();
    (
        Gate {
            reached,
            let_through: Mutex::new(let_through_rx),
        },
        GateKeeper {
            reached: reached_rx,
            let_through,
        },
    )
}

impl GateKeeper {
    async fn let_through(&mut self, calls: &[&str]) {
        for call in calls {
            let reached = tokio::time::timeout(Duration::from_secs(10), self.reached.recv())
                .await
                .expect("the Updater is asked")
                .expect("the gate is open");
            assert_eq!(reached, *call);
            self.let_through.send(()).unwrap();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Answer {
    Switches,
    Refuses,
    SwitchesUnanswered,
}

impl UpdaterControl for SwitchingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        let mut failures_left = self.status_failures_left.lock().unwrap();
        if *failures_left > 0 {
            *failures_left -= 1;
            return Err(nemu_home::updater_control::UPDATER_UNAVAILABLE.to_string());
        }
        drop(failures_left);
        let channel = self.channel.lock().unwrap().clone();
        Ok(ReleaseStatus {
            canary_convex_site_url: (channel == "canary")
                .then(|| self.canary_convex_site_url.clone())
                .flatten(),
            channel,
            ..idle()
        })
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
        self.pass_gate("switch_channel")?;
        let canary_ready =
            self.canary.registered() && self.canary.holds_membership(&self.owner_membership_id);
        self.asked
            .lock()
            .unwrap()
            .push((channel.to_string(), canary_ready));
        let answer = *self.answer.lock().unwrap();
        if answer == Answer::Refuses {
            return Err("the Updater refused the switch".to_string());
        }
        *self.channel.lock().unwrap() = channel.to_string();
        if answer == Answer::SwitchesUnanswered {
            return Err("the Updater did not answer: timed out".to_string());
        }
        Ok(SwitchChannelOutcome {
            channel: channel.to_string(),
            installed: false,
        })
    }

    fn maintenance_mode(&self) -> bool {
        false
    }

    fn open_link(
        &self,
        _client: &str,
        _offer: &str,
    ) -> Result<nemu_home::updater_control::UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }

    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String> {
        self.pass_gate("canary_convex_site_url")?;
        Ok(match channel {
            ReleaseChannel::Canary => self.canary_convex_site_url.clone(),
            ReleaseChannel::Stable => None,
        })
    }
}

struct Manifest {
    canary_convex_site_url: Option<String>,
    answer: Answer,
    gate: Option<Gate>,
}

struct Switching {
    home: Home,
    owner: Client,
    clouds: Clouds,
    updater: Arc<SwitchingUpdater>,
    audit_from: i64,
}

async fn switching(manifest: impl FnOnce(&Clouds) -> Manifest) -> Switching {
    let (mut home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let manifest = manifest(&clouds);
    let updater = Arc::new(SwitchingUpdater {
        canary_convex_site_url: manifest.canary_convex_site_url,
        answer: Mutex::new(manifest.answer),
        channel: Mutex::new("stable".to_string()),
        status_failures_left: Mutex::default(),
        canary: clouds.canary.clone(),
        owner_membership_id: owner.membership_id.clone(),
        asked: Mutex::default(),
        gate: manifest.gate,
    });
    home.state.updater = updater.clone();
    let home = home.rebuilt();
    let registration = start_core(&home, &clouds);
    home.state.canary_convex.keep(registration);
    let audit_from = newest_audit_id(&home).await;
    Switching {
        home,
        owner,
        clouds,
        updater,
        audit_from,
    }
}

fn naming_the_canary_convex(clouds: &Clouds) -> Manifest {
    Manifest {
        canary_convex_site_url: Some(clouds.canary.site_url()),
        answer: Answer::Switches,
        gate: None,
    }
}

async fn newest_audit_id(home: &Home) -> i64 {
    nemu_home::audit::list_recent(&home.state.db, 1)
        .await
        .unwrap()
        .first()
        .map_or(0, |record| record.id)
}

impl Switching {
    async fn read(&self, request: &str) -> Value {
        self.home.ask(&self.owner, json!({ "type": request })).await
    }

    async fn switch_to(&self, channel: &str) -> Value {
        self.home
            .ask(
                &self.owner,
                json!({ "type": "switchReleaseChannel", "channel": channel }),
            )
            .await
    }

    async fn channel_switch_audit(&self) -> Vec<Value> {
        nemu_home::audit::list_recent(&self.home.state.db, 200)
            .await
            .unwrap()
            .into_iter()
            .filter(|record| record.id > self.audit_from)
            .filter(|record| record.detail["action"] == "switchChannel")
            .map(|record| {
                json!({
                    "actorUserId": record.actor_user_id,
                    "summary": record.summary,
                    "detail": record.detail,
                })
            })
            .collect()
    }
}

fn channel_switch_record(channel: &str) -> Value {
    json!({
        "actorUserId": "owner-1",
        "summary": format!("switched Release channel to {channel}"),
        "detail": { "action": "switchChannel", "channel": channel },
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_switch_to_canary_registers_with_the_canary_convex_before_the_updater_is_asked() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;

    let reply = switching.switch_to("canary").await;

    assert_eq!(
        body_of(reply, "switchReleaseChannel"),
        json!({ "channel": "canary", "installed": false })
    );
    assert_eq!(switching.updater.asked(), [("canary".to_string(), true)]);
    assert!(switching.clouds.canary.registered());
    assert_eq!(
        switching.channel_switch_audit().await,
        [channel_switch_record("canary")]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unreachable_canary_convex_refuses_the_switch_and_leaves_the_home_on_stable() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(|_| Manifest {
        canary_convex_site_url: Some("http://127.0.0.1:1".to_string()),
        answer: Answer::Switches,
        gate: None,
    })
    .await;

    let reply = switching.switch_to("canary").await;

    assert_eq!(code(&reply), "canary_registration_failed", "{reply}");
    assert!(switching.updater.asked().is_empty());
    assert_eq!(switching.channel_switch_audit().await, [] as [Value; 0]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_canary_manifest_naming_no_canary_convex_refuses_the_switch() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(|_| Manifest {
        canary_convex_site_url: None,
        answer: Answer::Switches,
        gate: None,
    })
    .await;

    let reply = switching.switch_to("canary").await;

    assert_eq!(code(&reply), "canary_registration_failed", "{reply}");
    assert!(switching.updater.asked().is_empty());
    assert_eq!(switching.channel_switch_audit().await, [] as [Value; 0]);
    assert_eq!(switching.clouds.canary.all_calls(), 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_switch_the_updater_refuses_removes_the_canary_registration() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(|clouds| Manifest {
        answer: Answer::Refuses,
        ..naming_the_canary_convex(clouds)
    })
    .await;

    let reply = switching.switch_to("canary").await;

    assert_eq!(code(&reply), "updater_unavailable", "{reply}");
    assert_eq!(switching.updater.asked(), [("canary".to_string(), true)]);
    assert_eq!(switching.channel_switch_audit().await, [] as [Value; 0]);
    eventually("the Canary registration removed", || {
        !switching.clouds.canary.registered()
    })
    .await;
    assert!(
        !switching
            .clouds
            .canary
            .holds_membership(&switching.owner.membership_id)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_refused_switch_to_canary_keeps_a_home_already_on_canary_registered() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;
    let to_canary = switching.switch_to("canary").await;
    assert_eq!(to_canary["type"], "switchReleaseChannel", "{to_canary}");
    switching.updater.answer_from_now_on(Answer::Refuses);

    let reply = switching.switch_to("canary").await;

    assert_eq!(code(&reply), "updater_unavailable", "{reply}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(switching.clouds.canary.calls("/controllers/deregister"), 0);
    assert!(switching.clouds.canary.registered());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_switch_to_canary_the_updater_made_without_answering_keeps_the_registration() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(|clouds| Manifest {
        answer: Answer::SwitchesUnanswered,
        ..naming_the_canary_convex(clouds)
    })
    .await;

    let reply = switching.switch_to("canary").await;

    assert_eq!(code(&reply), "updater_unavailable", "{reply}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(switching.clouds.canary.calls("/controllers/deregister"), 0);
    assert!(switching.clouds.canary.registered());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_switch_to_stable_deregisters_and_retries_a_failed_deregister_in_the_background() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;
    let to_canary = switching.switch_to("canary").await;
    assert_eq!(to_canary["type"], "switchReleaseChannel", "{to_canary}");
    switching.clouds.canary.fail_deregistering(2);

    let reply = switching.switch_to("stable").await;

    assert_eq!(
        body_of(reply, "switchReleaseChannel"),
        json!({ "channel": "stable", "installed": false })
    );
    assert_eq!(switching.updater.asked()[1].0, "stable");
    eventually("the third deregistration to succeed", || {
        !switching.clouds.canary.registered()
    })
    .await;
    assert_eq!(switching.clouds.canary.calls("/controllers/deregister"), 3);
    assert_eq!(
        switching.channel_switch_audit().await,
        [
            channel_switch_record("stable"),
            channel_switch_record("canary")
        ]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_switch_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (gate, mut keeper) = gate();
    let switching = switching(|clouds| Manifest {
        gate: Some(gate),
        ..naming_the_canary_convex(clouds)
    })
    .await;

    let (reply, ()) = tokio::join!(
        switching.switch_to("canary"),
        keeper.let_through(&["canary_convex_site_url", "switch_channel"]),
    );

    assert_eq!(
        body_of(reply, "switchReleaseChannel"),
        json!({ "channel": "canary", "installed": false })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_release_status_read_on_canary_registers_with_the_canary_convex() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    for request in ["releaseStatus", "localReleaseStatus"] {
        let switching = switching(naming_the_canary_convex).await;
        switching.updater.now_on("canary");

        let reply = switching.read(request).await;

        assert_eq!(reply["type"], request, "{reply}");
        eventually("the Canary registration", || {
            switching.clouds.canary.registered()
                && switching
                    .clouds
                    .canary
                    .holds_membership(&switching.owner.membership_id)
        })
        .await;
        let registrations = switching.clouds.canary.calls("/controllers/register");
        switching.read(request).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            switching.clouds.canary.calls("/controllers/register"),
            registrations,
            "a second read of the same channel registers nothing again"
        );
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_system_status_read_on_canary_registers_with_the_canary_convex() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;
    switching.updater.now_on("canary");

    let reply = switching.read("getSystemStatus").await;

    assert_eq!(reply["type"], "systemStatus", "{reply}");
    eventually("the Canary registration", || {
        switching.clouds.canary.registered()
            && switching
                .clouds
                .canary
                .holds_membership(&switching.owner.membership_id)
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_health_sample_on_canary_registers_with_the_canary_convex_without_a_system_status_read() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;
    switching.updater.now_on("canary");

    nemu_home::system::tick(&switching.home.state).await;

    eventually("the Canary registration", || {
        switching.clouds.canary.registered()
            && switching
                .clouds
                .canary
                .holds_membership(&switching.owner.membership_id)
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_release_status_read_on_stable_leaves_the_canary_convex() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let switching = switching(naming_the_canary_convex).await;
    let to_canary = switching.switch_to("canary").await;
    assert_eq!(to_canary["type"], "switchReleaseChannel", "{to_canary}");
    switching.updater.now_on("stable");

    switching.read("localReleaseStatus").await;

    eventually("the Canary registration removed", || {
        !switching.clouds.canary.registered()
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_failed_startup_status_check_is_retried_until_the_canary_convex_is_joined() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let updater = Arc::new(SwitchingUpdater {
        canary_convex_site_url: Some(clouds.canary.site_url()),
        answer: Mutex::new(Answer::Switches),
        channel: Mutex::new("canary".to_string()),
        status_failures_left: Mutex::new(1),
        canary: clouds.canary.clone(),
        owner_membership_id: String::new(),
        asked: Mutex::default(),
        gate: None,
    });

    home.state.canary_convex.keep(start_core(&home, &clouds));
    let _startup = home.state.canary_convex.spawn_startup_follow(updater);

    eventually("the Canary registration", || clouds.canary.registered()).await;
}

struct GatedUpdater {
    gate: Gate,
    status: ReleaseStatus,
    unavailable: Option<String>,
}

impl GatedUpdater {
    fn answer<T>(&self, call: &str, answer: T) -> Result<T, String> {
        self.gate.pass(call)?;
        self.unavailable.clone().map_or(Ok(answer), Err)
    }
}

impl UpdaterControl for GatedUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        self.answer("status", self.status.clone())
    }

    fn status_check(&self) -> Result<ReleaseStatus, String> {
        self.answer("status_check", self.status.clone())
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        self.answer("install", ())
    }

    fn rollback(&self) -> Result<(), String> {
        self.answer("rollback", ())
    }

    fn switch_channel(&self, _channel: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".to_string())
    }

    fn maintenance_mode(&self) -> bool {
        self.answer("maintenance_mode", self.status.maintenance_mode)
            .unwrap_or(false)
    }

    fn open_link(
        &self,
        _client: &str,
        _offer: &str,
    ) -> Result<nemu_home::updater_control::UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }
}

async fn gated(status: ReleaseStatus, unavailable: Option<&str>) -> (Household, GateKeeper) {
    let (gate, keeper) = gate();
    let mut household = household().await;
    household.home.state.updater = Arc::new(GatedUpdater {
        gate,
        status,
        unavailable: unavailable.map(str::to_string),
    });
    household.home = household.home.rebuilt();
    (household, keeper)
}

async fn gated_status() -> (Household, GateKeeper) {
    gated(idle(), None).await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_system_status_read_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated_status().await;

    let (body, ()) = tokio::join!(household.status(), keeper.let_through(&["status_check"]));

    assert_eq!(
        super::system_status_tests::service(&body, "updater")["status"],
        "up",
        "{body}"
    );
    assert_eq!(body["identity"]["platformVersion"], "0.4.10");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_health_sample_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated_status().await;

    tokio::join!(household.sample(), keeper.let_through(&["status_check"]));

    let trend = body_of(
        household
            .home
            .ask(&household.owner, json!({ "type": "getHealthTrend" }))
            .await,
        "healthTrend",
    );
    let updater: Vec<&Value> = trend["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["service"] == "updater")
        .map(|event| &event["status"])
        .collect();
    assert_eq!(updater, [&json!("up")], "{trend}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_release_status_read_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated_status().await;

    let (body, ()) = tokio::join!(
        release_status(&household, &household.owner),
        keeper.let_through(&["status_check", "status"]),
    );

    assert_eq!(body["platformVersion"], "0.4.10", "{body}");
}

fn offering_a_newer_release() -> ReleaseStatus {
    ReleaseStatus {
        newer_release_available: true,
        available_release: Some(AvailableRelease {
            platform_version: "0.4.11".to_string(),
            release_notes: None,
        }),
        ..idle()
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_install_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated(offering_a_newer_release(), None).await;

    let (reply, ()) = tokio::join!(
        household.home.ask(
            &household.owner,
            json!({ "type": "installRelease", "platformVersion": "0.4.11" }),
        ),
        keeper.let_through(&["status", "install"]),
    );

    assert_eq!(body_of(reply, "installRelease"), json!({ "started": true }));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_install_the_unavailable_updater_held_is_refused_as_unavailable() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated(
        offering_a_newer_release(),
        Some("the Updater socket is closed"),
    )
    .await;

    let (reply, ()) = tokio::join!(
        household.home.ask(
            &household.owner,
            json!({ "type": "installRelease", "platformVersion": "0.4.11" }),
        ),
        keeper.let_through(&["status"]),
    );

    assert_eq!(code(&reply), "updater_unavailable", "{reply}");
    assert_eq!(
        reply["error"]["message"], "the Updater socket is closed",
        "{reply}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rollback_asks_the_updater_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated_status().await;

    let (reply, ()) = tokio::join!(
        household
            .home
            .ask(&household.owner, json!({ "type": "rollbackRelease" })),
        keeper.let_through(&["rollback"]),
    );

    assert_eq!(
        body_of(reply, "rollbackRelease"),
        json!({ "started": true })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rollback_the_unavailable_updater_held_is_refused_as_unavailable() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, mut keeper) = gated(idle(), Some("the Updater socket is closed")).await;

    let (reply, ()) = tokio::join!(
        household
            .home
            .ask(&household.owner, json!({ "type": "rollbackRelease" })),
        keeper.let_through(&["rollback"]),
    );

    assert_eq!(code(&reply), "updater_unavailable", "{reply}");
    assert_eq!(
        reply["error"]["message"], "the Updater socket is closed",
        "{reply}"
    );
}

async fn command_to_an_unknown_device(household: &Household) -> Value {
    household
        .home
        .ask(
            &household.owner,
            json!({
                "type": "command",
                "deviceId": "00000000-0000-4000-8000-000000000524",
                "payload": { "state": "ON" },
            }),
        )
        .await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_command_asks_for_maintenance_mode_without_holding_an_async_worker() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let in_maintenance = ReleaseStatus {
        maintenance_mode: true,
        ..idle()
    };
    let (household, mut keeper) = gated(in_maintenance, None).await;

    let (reply, ()) = tokio::join!(
        command_to_an_unknown_device(&household),
        keeper.let_through(&["maintenance_mode"]),
    );

    assert_eq!(code(&reply), "maintenance", "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_command_the_unavailable_updater_held_is_not_refused_for_maintenance() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let in_maintenance = ReleaseStatus {
        maintenance_mode: true,
        ..idle()
    };
    let (household, mut keeper) = gated(in_maintenance, Some("the Updater socket is closed")).await;

    let (reply, ()) = tokio::join!(
        command_to_an_unknown_device(&household),
        keeper.let_through(&["maintenance_mode"]),
    );

    assert_eq!(code(&reply), "device_not_found", "{reply}");
}
