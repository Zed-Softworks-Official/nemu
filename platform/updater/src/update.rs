use std::path::Path;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

const UPDATE_FILE: &str = "updater/update.json";
const RESULT_FILE: &str = "updater/update-result.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateKind {
    Install,
    Rollback,
}

impl UpdateKind {
    fn steps(self) -> Vec<UpdateStep> {
        match self {
            Self::Install => vec![
                UpdateStep::Preparing,
                UpdateStep::Installing,
                UpdateStep::CheckingHealth,
            ],
            Self::Rollback => vec![UpdateStep::RollingBack, UpdateStep::CheckingHealth],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStep {
    /// Bytes copied into the Rollback snapshot.
    Preparing,
    /// Services recreated, out of those the Release changes.
    Installing,
    /// Seconds continuously healthy, out of the health gate's 60.
    CheckingHealth,
    /// Bytes restored from the Rollback snapshot.
    RollingBack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepProgress {
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RollbackReason {
    HealthCheckFailed,
    RecreateFailed,
    SnapshotFailed,
    CommitFailed,
    OwnerRequested,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub kind: UpdateKind,
    pub steps: Vec<UpdateStep>,
    pub step: UpdateStep,
    pub step_progress: StepProgress,
    pub target_platform_version: Option<String>,
    pub previous_platform_version: Option<String>,
    /// Unix seconds.
    pub started_at: u64,
    /// True while a rollback could not finish and is waiting for a retry.
    pub stuck: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<RollbackReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum UpdateResult {
    #[serde(rename_all = "camelCase")]
    Installed {
        platform_version: String,
    },
    RolledBack {
        /// Absent for a rollback an Updater that predates Update records began.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<RollbackReason>,
    },
    RollbackStuck,
}

pub(crate) fn current_in_maintenance(controller_dir: &Path) -> Option<Update> {
    if !crate::install::maintenance_mode(controller_dir) {
        return None;
    }
    record(controller_dir)
}

fn record(controller_dir: &Path) -> Option<Update> {
    read(&controller_dir.join(UPDATE_FILE))
}

pub(crate) fn last_result(controller_dir: &Path) -> Option<UpdateResult> {
    read(&controller_dir.join(RESULT_FILE))
}

pub(crate) fn begin_install<'a>(
    controller_dir: &'a Path,
    target: &str,
    previous: Option<String>,
    started_at: u64,
    snapshot_bytes: u64,
) -> Meter<'a> {
    begin(
        controller_dir,
        UpdateKind::Install,
        Some(target.to_string()),
        previous,
        started_at,
        None,
    );
    enter(controller_dir, UpdateStep::Preparing, snapshot_bytes)
}

pub(crate) fn begin_rollback(
    controller_dir: &Path,
    target: Option<String>,
    previous: Option<String>,
    started_at: u64,
    reason: Option<RollbackReason>,
) {
    begin(
        controller_dir,
        UpdateKind::Rollback,
        target,
        previous,
        started_at,
        reason,
    );
}

pub(crate) fn switch_to_rollback(controller_dir: &Path, reason: RollbackReason) {
    modify(controller_dir, |update| {
        if update.kind == UpdateKind::Install {
            std::mem::swap(
                &mut update.target_platform_version,
                &mut update.previous_platform_version,
            );
        }
        update.kind = UpdateKind::Rollback;
        update.steps = UpdateKind::Rollback.steps();
        update.step = UpdateStep::RollingBack;
        update.step_progress = StepProgress { done: 0, total: 0 };
        update.reason = Some(reason);
    });
}

pub(crate) fn enter(controller_dir: &Path, step: UpdateStep, total: u64) -> Meter<'_> {
    modify(controller_dir, |update| {
        update.stuck = false;
        update.step = step;
        update.step_progress = StepProgress { done: 0, total };
    });
    Meter {
        controller_dir,
        done: 0,
        total,
    }
}

pub(crate) fn installed(controller_dir: &Path, platform_version: &str) {
    finish(
        controller_dir,
        &UpdateResult::Installed {
            platform_version: platform_version.to_string(),
        },
    );
}

pub(crate) fn abandoned(controller_dir: &Path, reason: RollbackReason) {
    finish(
        controller_dir,
        &UpdateResult::RolledBack {
            reason: Some(reason),
        },
    );
}

pub(crate) fn rolled_back(controller_dir: &Path) {
    let reason = record(controller_dir).and_then(|update| update.reason);
    finish(controller_dir, &UpdateResult::RolledBack { reason });
}

pub(crate) fn stuck(controller_dir: &Path) {
    if record(controller_dir).is_none() {
        return;
    }
    modify(controller_dir, |update| update.stuck = true);
    write(
        &controller_dir.join(RESULT_FILE),
        &UpdateResult::RollbackStuck,
    );
}

pub(crate) struct Meter<'a> {
    controller_dir: &'a Path,
    done: u64,
    total: u64,
}

impl Meter<'_> {
    pub(crate) fn add(&mut self, amount: u64) {
        self.set(self.done.saturating_add(amount));
    }

    pub(crate) fn set(&mut self, done: u64) {
        let done = done.min(self.total);
        if done == self.done {
            return;
        }
        let percent = |value: u64| value.saturating_mul(100) / self.total.max(1);
        let changed = percent(done) != percent(self.done) || done == self.total || done < self.done;
        self.done = done;
        if changed {
            modify(self.controller_dir, |update| {
                update.step_progress.done = done
            });
        }
    }

    pub(crate) fn complete(&mut self) {
        self.set(self.total);
    }
}

fn begin(
    controller_dir: &Path,
    kind: UpdateKind,
    target: Option<String>,
    previous: Option<String>,
    started_at: u64,
    reason: Option<RollbackReason>,
) {
    let _ = std::fs::remove_file(controller_dir.join(RESULT_FILE));
    write(
        &controller_dir.join(UPDATE_FILE),
        &Update {
            kind,
            steps: kind.steps(),
            step: kind.steps()[0],
            step_progress: StepProgress { done: 0, total: 0 },
            target_platform_version: target,
            previous_platform_version: previous,
            started_at,
            stuck: false,
            reason,
        },
    );
}

fn finish(controller_dir: &Path, result: &UpdateResult) {
    write(&controller_dir.join(RESULT_FILE), result);
}

pub(crate) fn close(controller_dir: &Path) {
    let _ = std::fs::remove_file(controller_dir.join(UPDATE_FILE));
}

fn modify(controller_dir: &Path, change: impl FnOnce(&mut Update)) {
    let path = controller_dir.join(UPDATE_FILE);
    if let Some(mut update) = read::<Update>(&path) {
        change(&mut update);
        write(&path, &update);
    }
}

fn read<T: DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn write(path: &Path, value: &impl Serialize) {
    let Ok(bytes) = serde_json::to_vec(value) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let staged = path.with_extension("next");
    if std::fs::write(&staged, bytes).is_ok() {
        let _ = std::fs::rename(&staged, path);
    }
}
