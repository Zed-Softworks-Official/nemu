use chrono::serde::ts_seconds;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::audit::{AuditKind, AuditWrite};
use crate::error::Error;
use crate::updater_control::{StepProgress, UPDATER_UNAVAILABLE, unknown_as_none};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsStatus {
    pub os_version: String,
    pub board: String,
    pub os_release: OsReleaseCheck,
    #[serde(
        default,
        deserialize_with = "unknown_as_none",
        skip_serializing_if = "Option::is_none"
    )]
    pub update: Option<OsUpdate>,
    #[serde(
        default,
        deserialize_with = "unknown_as_none",
        skip_serializing_if = "Option::is_none"
    )]
    pub last_update_result: Option<OsUpdateResult>,
    pub update_window: OsUpdateWindow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_expected_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub support_access: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OsUpdateWindow {
    pub start: String,
    pub end: String,
    pub timezone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "result",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OsReleaseCheck {
    NoneToInstall,
    Available {
        os_version: String,
        release_notes: Option<String>,
    },
    Failed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(other)]
    NotChecked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OsUpdateStep {
    Downloading,
    Writing,
    ReadyToRestart,
    StoppingServices,
    Restarting,
    CheckingHealth,
    FallingBack,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsUpdate {
    pub step: OsUpdateStep,
    pub step_progress: StepProgress,
    #[serde(deserialize_with = "ts_seconds::deserialize")]
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_os_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsUpdateResult {
    #[serde(flatten)]
    pub outcome: OsUpdateOutcome,
    #[serde(deserialize_with = "ts_seconds::deserialize")]
    pub started_at: DateTime<Utc>,
    #[serde(deserialize_with = "ts_seconds::deserialize")]
    pub finished_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum OsUpdateOutcome {
    Installed,
    FellBack {
        #[serde(
            default,
            deserialize_with = "unknown_as_none",
            skip_serializing_if = "Option::is_none"
        )]
        reason: Option<FallBackReason>,
    },
    Failed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FallBackReason {
    DidNotStart,
    Interrupted,
    Unhealthy { service: String },
    NotConfirmed { error: String },
}

impl OsStatus {
    pub(crate) fn update_running(&self) -> bool {
        self.update
            .as_ref()
            .is_some_and(|update| update.step != OsUpdateStep::ReadyToRestart)
    }

    pub(crate) fn hide_owner_details(&mut self) {
        if let OsReleaseCheck::Failed { error } = &mut self.os_release {
            *error = None;
        }
        if let Some(update) = &mut self.update {
            update.target_os_version = None;
            update.previous_os_version = None;
        }
        if let Some(result) = &mut self.last_update_result {
            result.os_version = None;
            match &mut result.outcome {
                OsUpdateOutcome::Installed => {}
                OsUpdateOutcome::FellBack { reason } => *reason = None,
                OsUpdateOutcome::Failed { error } => *error = None,
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OsInstallRefusal {
    UpdateRunning,
    OsUpdateRunning,
    BackupRunning,
    RestoreRunning,
    RestartRunning,
    ControllerBusy,
    UpdateUnfinished,
    RollbackUnfinished,
    InMaintenance,
    Commissioning,
    CheckFailed(String),
    NothingToInstall,
    Unavailable(String),
}

impl OsInstallRefusal {
    pub fn from_updater(reason: Option<&str>, message: String) -> Self {
        match reason {
            Some("updateRunning") => Self::UpdateRunning,
            Some("osUpdateRunning") => Self::OsUpdateRunning,
            Some("backupRunning") => Self::BackupRunning,
            Some("restoreRunning") => Self::RestoreRunning,
            Some("restartRunning") => Self::RestartRunning,
            Some("hostBusy") => Self::ControllerBusy,
            Some("updateUnfinished") => Self::UpdateUnfinished,
            Some("rollbackUnfinished") => Self::RollbackUnfinished,
            Some("inMaintenance") => Self::InMaintenance,
            Some("commissioning") => Self::Commissioning,
            Some("checkFailed") => Self::CheckFailed(message),
            Some("nothingToInstall") => Self::NothingToInstall,
            _ => Self::Unavailable(message),
        }
    }

    pub(crate) fn unavailable() -> Self {
        Self::Unavailable(UPDATER_UNAVAILABLE.to_string())
    }
}

impl From<OsInstallRefusal> for Error {
    fn from(refusal: OsInstallRefusal) -> Self {
        let (code, message) = match refusal {
            OsInstallRefusal::UpdateRunning => (
                "update_running",
                "An Update is running. Try again after it.",
            ),
            OsInstallRefusal::OsUpdateRunning => (
                "os_update_running",
                "An OS update is running. Try again after it.",
            ),
            OsInstallRefusal::BackupRunning => (
                "backup_running",
                "A Home backup is running. Try again after it.",
            ),
            OsInstallRefusal::RestoreRunning => (
                "restore_running",
                "A Home restore is running. Try again after it.",
            ),
            OsInstallRefusal::RestartRunning => (
                "restart_running",
                "A service is being restarted. Try again after it.",
            ),
            OsInstallRefusal::ControllerBusy => (
                "controller_busy",
                "The Controller is busy. Try again in a minute.",
            ),
            OsInstallRefusal::UpdateUnfinished => (
                "update_unfinished",
                "An Update that was cut off isn't finished. Try again after it.",
            ),
            OsInstallRefusal::RollbackUnfinished => (
                "rollback_unfinished",
                "A Rollback isn't finished. Try again after it.",
            ),
            OsInstallRefusal::InMaintenance => ("maintenance", "The Home is in Maintenance mode."),
            OsInstallRefusal::Commissioning => (
                "commissioning_running",
                "A Device is being added. Try again after it.",
            ),
            OsInstallRefusal::NothingToInstall => {
                ("no_os_release", "There is no OS release to install.")
            }
            OsInstallRefusal::CheckFailed(message) => {
                return Error::service_unavailable(
                    "os_release_check_failed",
                    format!("The Controller couldn't check for an OS release: {message}"),
                );
            }
            OsInstallRefusal::Unavailable(message) => {
                return Error::service_unavailable("updater_unavailable", message);
            }
        };
        Error::conflict(code, message)
    }
}

pub(crate) fn install_audit(actor_user_id: Option<String>) -> AuditWrite {
    AuditWrite {
        kind: AuditKind::Update,
        actor_user_id,
        summary: "asked to install the OS release now".to_string(),
        detail: serde_json::json!({ "action": "installOsRelease" }),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn what_core_does_not_know_yet_leaves_the_rest_of_the_status_readable() {
        let status: OsStatus = serde_json::from_value(json!({
            "osVersion": "0.3.0",
            "board": "pi5",
            "osRelease": { "result": "postponed", "until": 5 },
            "update": {
                "step": "polishing",
                "stepProgress": { "done": 1, "total": 2 },
                "startedAt": 1_767_225_600,
                "targetOsVersion": "0.4.0",
                "previousOsVersion": "0.3.0",
            },
            "lastUpdateResult": {
                "outcome": "fellBack",
                "osVersion": "0.4.0",
                "startedAt": 1_767_225_600,
                "finishedAt": 1_767_226_200,
                "reason": { "kind": "tooWarm" },
            },
            "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
        }))
        .unwrap();

        assert_eq!(status.os_release, OsReleaseCheck::NotChecked);
        assert_eq!(status.update.unwrap().step, OsUpdateStep::Unknown);
        assert_eq!(
            status.last_update_result.unwrap().outcome,
            OsUpdateOutcome::FellBack { reason: None }
        );
    }

    #[test]
    fn a_release_that_waits_for_its_restart_is_not_a_running_os_update() {
        let status = |step: &str| -> OsStatus {
            serde_json::from_value(json!({
                "osVersion": "0.3.0",
                "board": "pi5",
                "osRelease": { "result": "notChecked" },
                "update": {
                    "step": step,
                    "stepProgress": { "done": 0, "total": 0 },
                    "startedAt": 1_767_225_600,
                },
                "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
            }))
            .unwrap()
        };

        assert!(!status("readyToRestart").update_running());
        for step in ["downloading", "writing", "stoppingServices", "polishing"] {
            assert!(status(step).update_running(), "{step}");
        }
    }
}
