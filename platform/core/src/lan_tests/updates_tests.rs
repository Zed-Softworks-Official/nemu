//! NEM-306: the Release status an Owner and a Member read through Core's
//! HTTP router. Only Owners see Update versions and the rollback reason.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use axum::http::StatusCode;
use nemu_home::updater_control::{
    ReleaseStatus, RollbackReason, StepProgress, SwitchChannelOutcome, Update, UpdateKind,
    UpdateResult, UpdateStep, UpdaterControl,
};
use serde_json::{Value, json};

use super::system_status_tests::{Household, household};

/// An Updater that always reports `status`.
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
    }
}

async fn reporting(status: ReleaseStatus) -> Household {
    let mut household = household().await;
    household.home.state.updater = Arc::new(ReportingUpdater { status });
    household.home = household.home.rebuilt();
    household
}

async fn release_status(household: &Household, session: &str) -> Value {
    let (status, body) = household
        .home
        .call("GET", "/api/updates", Some(session), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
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
    assert_eq!(
        release_status(&household, &household.owner_session).await,
        owner
    );

    let mut member = shared;
    member["update"] = json!({
        "kind": "rollback",
        "steps": ["rollingBack", "checkingHealth"],
        "step": "rollingBack",
        "stepProgress": { "done": 40, "total": 100 },
        "stuck": false,
    });
    assert_eq!(
        release_status(&household, &household.member_session).await,
        member
    );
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

        let read = release_status(&household, &household.owner_session).await;
        assert_eq!(read["lastUpdateResult"], owner);
        assert_eq!(read["platformVersion"], "0.4.10");
        let read = release_status(&household, &household.member_session).await;
        assert_eq!(read["lastUpdateResult"], member);
        assert_eq!(read["platformVersion"], "0.4.10");
    }
}
