use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use nemu_home::updater_control::{
    ReleaseChannel, ReleaseStatus, RollbackReason, StepProgress, SwitchChannelOutcome, Update,
    UpdateKind, UpdateResult, UpdateStep, UpdaterControl,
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

/// An Updater, starting on Stable, that switches channel, or refuses to. It
/// notes each channel it is asked for, and whether the Canary Convex then
/// held the Home's registration and the Owner's Membership.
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

    /// Moves the Home to `channel` without Core asking, as a restore or an
    /// installer run does.
    fn now_on(&self, channel: &str) {
        *self.channel.lock().unwrap() = channel.to_string();
    }

    /// Waits, blocking its thread, until the test lets `call` through.
    fn pass_gate(&self, call: &str) -> Result<(), String> {
        let Some(gate) = &self.gate else {
            return Ok(());
        };
        gate.reached.send(call.to_string()).unwrap();
        gate.let_through
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| format!("{call} was never let through"))
    }
}

/// Holds each Updater call until the test lets it through. A call made on
/// an async worker holds the worker, so the test can't let it through.
struct Gate {
    reached: tokio::sync::mpsc::UnboundedSender<String>,
    let_through: Mutex<mpsc::Receiver<()>>,
}

/// The test's side of a [`Gate`].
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
    /// Lets each of `calls` through, in order, once the Updater reaches it.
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

/// How the Updater answers a channel switch.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Answer {
    Switches,
    /// Refuses, staying on its channel, as one already in maintenance does.
    Refuses,
    /// Switches, but its answer never reaches Core, which times out.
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

/// How the Updater answers in a test.
struct Manifest {
    canary_convex_site_url: Option<String>,
    answer: Answer,
    gate: Option<Gate>,
}

/// A Home with an Owner, wired as `main` wires Core: production Convex, a
/// Canary Convex registration handed to the Home, and `manifest`'s Updater.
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

    /// The channel switch Audit records this test wrote, newest first.
    /// Earlier tests' records share the Audit log.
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
    // Nothing listens on port 1.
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

    // A single-threaded test runtime: an Updater call held on its worker
    // stops the keeper from ever letting it through.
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
