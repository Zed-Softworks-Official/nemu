use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use chrono::DateTime;
use serde_json::{Map, Value, json};
use updater::{
    ClockSync, FallBackReason, GateFailure, LinkAnswer, OsInstallRefusal, OsInstallRefusalReason,
    OsReleaseCheck, OsStatus, OsUpdate, OsUpdateOutcome, OsUpdateResult, OsUpdateStep, OsVersion,
    ReleaseChannel, ReleaseStatus, StepProgress, SwitchOutcome, SystemSlot, TrialStart,
    UpdateWindow, UpdaterOps, ZigbeeCoordinator, bind_control_socket, serve_control_socket,
};

use super::fixture::{body_of, code};
use super::system_status_tests::{Household, household};
use crate::updater_control::SocketUpdater;
use nemu_relay::handler::RequestPath;

const STARTED_AT: u64 = 1_767_225_600;
const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/protocol/testdata/os-update/os-status.json"
);

struct ControllerUpdater {
    os: Mutex<Option<OsStatus>>,
    refusal: Mutex<Option<OsInstallRefusal>>,
    channel_reads: AtomicUsize,
    installs: AtomicUsize,
}

impl ControllerUpdater {
    fn release_status(&self) -> ReleaseStatus {
        ReleaseStatus {
            platform_version: "0.4.10".into(),
            channel: ReleaseChannel::Stable,
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: true,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
            os: self.os.lock().unwrap().clone().map(Box::new),
        }
    }
}

impl UpdaterOps for ControllerUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        self.channel_reads.fetch_add(1, Ordering::SeqCst);
        Ok(self.release_status())
    }
    fn local_status(&self) -> Result<ReleaseStatus, String> {
        Ok(self.release_status())
    }
    fn maintenance_mode(&self) -> bool {
        false
    }
    fn start_install(&self, _: Option<&str>) -> Result<(), String> {
        Err("not under test".into())
    }
    fn start_rollback(&self) -> Result<(), String> {
        Err("not under test".into())
    }
    fn start_os_release_install(&self) -> Result<(), OsInstallRefusal> {
        if let Some(refusal) = self.refusal.lock().unwrap().clone() {
            return Err(refusal);
        }
        self.installs.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn set_update_window(&self, _: &UpdateWindow) -> Result<(), String> {
        Ok(())
    }
    fn switch_channel(&self, _: ReleaseChannel) -> Result<SwitchOutcome, String> {
        Err("not under test".into())
    }
    fn open_link(&self, _: &str, _: &str) -> Result<LinkAnswer, String> {
        Err("not under test".into())
    }
    fn canary_convex_site_url(&self, _: ReleaseChannel) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn clock_sync(&self) -> ClockSync {
        ClockSync::Synchronized
    }
    fn zigbee_coordinator(&self) -> Option<ZigbeeCoordinator> {
        None
    }
}

async fn on_nemu_os(os: Option<OsStatus>) -> (Household, Arc<ControllerUpdater>) {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let socket = PathBuf::from(format!(
        "/tmp/nemu-os-update-{}-{}/updater.sock",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let updater = Arc::new(ControllerUpdater {
        os: Mutex::new(os),
        refusal: Mutex::default(),
        channel_reads: AtomicUsize::default(),
        installs: AtomicUsize::default(),
    });
    let listener = bind_control_socket(&socket, 0).unwrap();
    let ops = Arc::clone(&updater);
    std::thread::spawn(move || serve_control_socket(listener, ops));
    let mut household = household().await;
    household.home.state.updater = Arc::new(SocketUpdater::new(socket));
    household.home = household.home.rebuilt();
    (household, updater)
}

fn version(text: &str) -> OsVersion {
    OsVersion::parse(text).unwrap()
}

fn idle() -> OsStatus {
    OsStatus {
        os_version: version("0.3.0"),
        board: "pi5".into(),
        os_release: OsReleaseCheck::NoneToInstall,
        update: None,
        last_update_result: None,
        update_window: UpdateWindow::parse("23:30", "01:00", "Europe/London").unwrap(),
        restart_expected_at: None,
        support_access: false,
    }
}

fn running(step: OsUpdateStep, done: u64, total: u64) -> OsStatus {
    OsStatus {
        os_release: OsReleaseCheck::NotChecked,
        update: Some(OsUpdate {
            target_os_version: version("0.4.0"),
            target_build: "build-of-0.4.0".into(),
            previous_os_version: version("0.3.0"),
            started_at: STARTED_AT,
            step,
            step_started_at: STARTED_AT + 60,
            step_progress: StepProgress { done, total },
        }),
        ..idle()
    }
}

fn ended(outcome: OsUpdateOutcome) -> OsStatus {
    OsStatus {
        last_update_result: Some(OsUpdateResult {
            os_version: version("0.4.0"),
            started_at: STARTED_AT,
            finished_at: STARTED_AT + 600,
            outcome,
        }),
        ..idle()
    }
}

fn start() -> TrialStart {
    TrialStart {
        slot: SystemSlot::B,
        interrupted_starts: 0,
        healthy_before: BTreeSet::new(),
    }
}

fn fell_back(reason: Value) -> OsStatus {
    let reason: FallBackReason = serde_json::from_value(reason).unwrap();
    ended(OsUpdateOutcome::FellBack { reason })
}

fn cases() -> Vec<(&'static str, OsStatus)> {
    let waiting = OsStatus {
        os_release: OsReleaseCheck::Available {
            os_version: version("0.4.0"),
            release_notes: Some("- Newer kernel".into()),
        },
        restart_expected_at: DateTime::from_timestamp(STARTED_AT as i64 + 7200, 0),
        ..running(
            OsUpdateStep::ReadyToRestart {
                slot: SystemSlot::B,
                interrupted_starts: 0,
                healthy_before: Default::default(),
            },
            0,
            0,
        )
    };
    let check_failed = OsStatus {
        os_release: OsReleaseCheck::Failed {
            error: "the OS manifest did not download".into(),
        },
        ..idle()
    };
    vec![
        ("upToDate", idle()),
        (
            "supportAccess",
            OsStatus {
                support_access: true,
                ..idle()
            },
        ),
        ("checkFailed", check_failed),
        ("waiting", waiting),
        ("downloading", running(OsUpdateStep::Downloading, 40, 100)),
        ("writing", running(OsUpdateStep::Writing, 0, 0)),
        (
            "stoppingServices",
            running(OsUpdateStep::StoppingServices(start()), 0, 0),
        ),
        (
            "restarting",
            running(
                OsUpdateStep::Restarting {
                    start: start(),
                    boot_id: "boot".into(),
                },
                0,
                0,
            ),
        ),
        (
            "checkingHealth",
            running(OsUpdateStep::CheckingHealth(start()), 12, 60),
        ),
        (
            "fallingBack",
            running(
                OsUpdateStep::FallingBack {
                    start: start(),
                    reason: GateFailure::NotConfirmed {
                        error: "no slot".into(),
                    },
                },
                0,
                0,
            ),
        ),
        ("installed", ended(OsUpdateOutcome::Installed)),
        (
            "fellBackUnhealthy",
            fell_back(json!({ "kind": "unhealthy", "service": "zigbee" })),
        ),
        (
            "fellBackNotConfirmed",
            fell_back(json!({ "kind": "notConfirmed", "error": "no slot" })),
        ),
        (
            "fellBackDidNotStart",
            fell_back(json!({ "kind": "didNotStart" })),
        ),
        (
            "fellBackInterrupted",
            fell_back(json!({ "kind": "interrupted" })),
        ),
        (
            "failed",
            ended(OsUpdateOutcome::Failed {
                error: "Docker does not answer".into(),
            }),
        ),
    ]
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_state_of_the_operating_system_reaches_members_as_the_clients_read_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = on_nemu_os(None).await;
    let Household {
        home,
        owner,
        member,
        ..
    } = &household;
    let mut seen = Map::new();
    for (name, os) in cases() {
        *updater.os.lock().unwrap() = Some(os);
        let mut by_role = Map::new();
        for (role, client) in [("owner", owner), ("member", member)] {
            let mut read = Vec::new();
            for path in [home.link(), RequestPath::RELAY] {
                for route in ["releaseStatus", "localReleaseStatus"] {
                    let reply = home.ask_on(path, client, json!({ "type": route }));
                    read.push(body_of(reply.await, route)["os"].clone());
                }
            }
            read.dedup();
            assert_eq!(read.len(), 1, "every route and path agree: {name} {role}");
            by_role.insert(role.into(), read.remove(0));
        }
        seen.insert(name.into(), by_role.into());
    }
    let seen = Value::Object(seen);

    let expected: Value = serde_json::from_slice(&std::fs::read(FIXTURE).unwrap()).unwrap();
    assert_eq!(
        seen,
        expected,
        "{}",
        serde_json::to_string_pretty(&seen).unwrap()
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_home_without_nemu_os_reports_no_operating_system() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, _updater) = on_nemu_os(None).await;
    for route in ["releaseStatus", "localReleaseStatus"] {
        let reply = household
            .home
            .ask(&household.owner, json!({ "type": route }))
            .await;
        assert_eq!(body_of(reply, route).get("os"), None, "{route}");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_channel_is_not_read_while_an_os_update_runs() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = on_nemu_os(None).await;
    let read_with = |os: OsStatus| {
        *updater.os.lock().unwrap() = Some(os);
        let asked = household
            .home
            .ask(&household.member, json!({ "type": "releaseStatus" }));
        async {
            asked.await;
            updater.channel_reads.swap(0, Ordering::SeqCst)
        }
    };
    let waits = cases().remove(2).1;

    assert_eq!(read_with(running(OsUpdateStep::Downloading, 1, 2)).await, 0);
    assert_eq!(read_with(waits).await, 1);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_installs_the_os_release_now_on_a_local_link_and_over_the_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = on_nemu_os(Some(idle())).await;
    let Household {
        home,
        owner,
        member,
        ..
    } = &household;
    let install = || json!({ "type": "installOsRelease" });

    for (path, installs) in [(home.link(), 1), (RequestPath::RELAY, 2)] {
        let refused = home.ask_on(path, member, install()).await;
        assert_eq!(code(&refused), "owner_required", "{refused}");

        let started = home.ask_on(path, owner, install()).await;

        assert_eq!(
            body_of(started, "installOsRelease"),
            json!({ "started": true })
        );
        assert_eq!(updater.installs.load(Ordering::SeqCst), installs);
    }
    let records = home.audit_records().await;
    let ours: Vec<&Value> = records
        .iter()
        .take_while(|record| record["kind"] != "access_client_paired")
        .collect();
    let record = json!({
        "kind": "update",
        "actorUserId": "owner-1",
        "summary": "asked to install the OS release now",
        "detail": { "action": "installOsRelease" },
    });
    assert_eq!(ours, [&record, &record]);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_os_release_that_can_not_be_installed_now_says_why() {
    use OsInstallRefusalReason as Reason;
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (household, updater) = on_nemu_os(Some(idle())).await;
    for (reason, expected) in [
        (Some(Reason::UpdateRunning), "update_running"),
        (Some(Reason::OsUpdateRunning), "os_update_running"),
        (Some(Reason::BackupRunning), "backup_running"),
        (Some(Reason::RestoreRunning), "restore_running"),
        (Some(Reason::RestartRunning), "restart_running"),
        (Some(Reason::HostBusy), "controller_busy"),
        (Some(Reason::UpdateUnfinished), "update_unfinished"),
        (Some(Reason::RollbackUnfinished), "rollback_unfinished"),
        (Some(Reason::InMaintenance), "maintenance"),
        (Some(Reason::Commissioning), "commissioning_running"),
        (Some(Reason::CheckFailed), "os_release_check_failed"),
        (Some(Reason::NothingToInstall), "no_os_release"),
        (None, "updater_unavailable"),
    ] {
        *updater.refusal.lock().unwrap() = Some(OsInstallRefusal {
            reason,
            message: "the Updater's own words".into(),
        });
        for path in [household.home.link(), RequestPath::RELAY] {
            let refused = household
                .home
                .ask_on(
                    path,
                    &household.owner,
                    json!({ "type": "installOsRelease" }),
                )
                .await;
            assert_eq!(code(&refused), expected, "{refused}");
        }
    }
    assert_eq!(updater.installs.load(Ordering::SeqCst), 0);
}
