use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::boot::Boot;
use crate::files::{self, failed};
use crate::gate_service::GateService;
use crate::host_lock::{HostJob, HostLock, HostLockError};
use crate::install::{InstallEnv, UPDATE_HEADROOM_BYTES, maintenance_mode};
use crate::os_manifest::{OsFile, OsVersion};
use crate::os_publish::describe_file;
use crate::os_release::{OsHost, OsIdentity, OsOffer, offered_os_release, read_identity};
use crate::system_slot::{SystemSlot, SystemSlots};
use crate::update::{self, Meter, StepProgress};
use crate::update_window::at_unix_seconds;

const RECORD_FILE: &str = "updater/os-update.json";
const RESULT_FILE: &str = "updater/os-update-result.json";
const FAILED_START_FILE: &str = "updater/os-update-failed-start.json";
const BUNDLE_FILE: &str = "updater/os-update.bundle";
const MEGABYTE: u64 = 1_000_000;
const PERCENT: u64 = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialStart {
    pub slot: SystemSlot,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub interrupted_starts: u8,
    pub healthy_before: BTreeSet<GateService>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "step",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OsUpdateStep {
    Downloading,
    Writing,
    ReadyToRestart {
        slot: SystemSlot,
        #[serde(default, skip_serializing_if = "is_zero")]
        interrupted_starts: u8,
        #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
        healthy_before: BTreeSet<GateService>,
    },
    StoppingServices(TrialStart),
    Restarting {
        #[serde(flatten)]
        start: TrialStart,
        boot_id: String,
    },
    CheckingHealth(TrialStart),
    FallingBack {
        #[serde(flatten)]
        start: TrialStart,
        reason: GateFailure,
    },
}

impl OsUpdateStep {
    pub(crate) fn trial_start(&self) -> Option<&TrialStart> {
        match self {
            Self::Downloading | Self::Writing | Self::ReadyToRestart { .. } => None,
            Self::StoppingServices(start)
            | Self::Restarting { start, .. }
            | Self::CheckingHealth(start)
            | Self::FallingBack { start, .. } => Some(start),
        }
    }
}

fn is_zero(count: &u8) -> bool {
    *count == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GateFailure {
    Unhealthy { service: GateService },
    NotConfirmed { error: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FallBackReason {
    DidNotStart,
    Interrupted,
    #[serde(untagged)]
    Gate(GateFailure),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsUpdate {
    pub target_os_version: OsVersion,
    pub target_build: String,
    pub previous_os_version: OsVersion,
    pub started_at: u64,
    #[serde(flatten)]
    pub step: OsUpdateStep,
    pub step_started_at: u64,
    pub step_progress: StepProgress,
}

impl OsUpdate {
    pub(crate) fn is_ready(&self) -> bool {
        matches!(self.step, OsUpdateStep::ReadyToRestart { .. })
    }

    pub(crate) fn ended(&self, outcome: OsUpdateOutcome, finished_at: u64) -> OsUpdateResult {
        OsUpdateResult {
            os_version: self.target_os_version,
            started_at: self.started_at,
            finished_at,
            outcome,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct FailedStart {
    at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsUpdateResult {
    pub os_version: OsVersion,
    pub started_at: u64,
    pub finished_at: u64,
    #[serde(flatten)]
    pub outcome: OsUpdateOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum OsUpdateOutcome {
    Failed { error: String },
    Installed,
    FellBack { reason: FallBackReason },
}

pub trait Downloads {
    fn open(&self, url: &str) -> Result<Box<dyn Read>, String>;
}

pub struct OsUpdateEnv<'a> {
    pub(crate) host: OsHost<'a>,
    pub(crate) slots: &'a dyn SystemSlots,
    pub(crate) downloads: &'a dyn Downloads,
    pub(crate) boot: &'a dyn Boot,
}

pub(crate) fn record(controller_dir: &Path) -> Option<OsUpdate> {
    update::read(&controller_dir.join(RECORD_FILE))
}

pub(crate) fn write_record(controller_dir: &Path, update: &OsUpdate) -> Result<(), String> {
    update::write(&controller_dir.join(RECORD_FILE), update)
}

pub(crate) fn record_is_unreadable(controller_dir: &Path) -> bool {
    controller_dir.join(RECORD_FILE).exists() && record(controller_dir).is_none()
}

pub(crate) fn trial_start_underway(controller_dir: &Path) -> bool {
    record(controller_dir).is_some_and(|update| update.step.trial_start().is_some())
}

pub(crate) fn last_result(controller_dir: &Path) -> Option<OsUpdateResult> {
    update::read(&controller_dir.join(RESULT_FILE))
}

pub(crate) fn write_result(controller_dir: &Path, result: &OsUpdateResult) -> Result<(), String> {
    update::write(&controller_dir.join(RESULT_FILE), result)
}

pub(crate) fn clear_result(controller_dir: &Path) -> Result<(), String> {
    files::remove(&controller_dir.join(RESULT_FILE))
}

pub(crate) fn note_failed_start(controller_dir: &Path, at: u64) {
    let noted = update::write(&controller_dir.join(FAILED_START_FILE), &FailedStart { at });
    if let Err(error) = noted {
        eprintln!("updater: {error}");
    }
}

pub(crate) fn start_failed(
    controller_dir: &Path,
    update: &OsUpdate,
    error: String,
    at: u64,
) -> Result<(), String> {
    note_failed_start(controller_dir, at);
    write_result(
        controller_dir,
        &update.ended(OsUpdateOutcome::Failed { error }, at),
    )
}

pub(crate) fn start_failed_at(controller_dir: &Path) -> Option<DateTime<Utc>> {
    let failed: FailedStart = update::read(&controller_dir.join(FAILED_START_FILE))?;
    at_unix_seconds(failed.at)
}

pub(crate) fn recover(controller_dir: &Path, env: &InstallEnv<'_>) {
    let recovered = env
        .os
        .as_ref()
        .map_or(Ok(()), |os| clear_leftovers(controller_dir, os));
    if let Err(error) = recovered {
        eprintln!("updater: could not clear an OS update that was cut off: {error}");
    }
}

pub(crate) fn prepare(controller_dir: &Path, env: &InstallEnv<'_>) {
    let prepared = env
        .os
        .as_ref()
        .map_or(Ok(()), |os| prepare_offered(controller_dir, env, os));
    if let Err(error) = prepared {
        eprintln!("updater: could not prepare an OS update: {error}");
    }
}

fn clear_leftovers(controller_dir: &Path, os: &OsUpdateEnv<'_>) -> Result<(), String> {
    let left = |file: &str| controller_dir.join(file).exists();
    if !left(RECORD_FILE) && !left(BUNDLE_FILE) {
        return Ok(());
    }
    let Some(running) = read_identity(os.host.identity_file)? else {
        return Ok(());
    };
    if let Some(update) = record(controller_dir)
        && let OsUpdateStep::ReadyToRestart { slot, .. } = update.step
        && update.target_build != running.build
        && os.slots.running()?.slot != slot
    {
        return Ok(());
    }
    match lock(controller_dir)? {
        Some(_host) => clear(controller_dir),
        None => Ok(()),
    }
}

#[derive(Debug)]
pub(crate) struct Offered {
    running: OsIdentity,
    offer: OsOffer,
}

impl Offered {
    pub(crate) fn is(&self, update: &OsUpdate) -> bool {
        update.target_os_version == self.offer.os_version && update.target_build == self.offer.build
    }
}

pub(crate) fn offered(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<Option<Offered>, String> {
    let Some(os) = &env.os else {
        return Ok(None);
    };
    let Some(running) = read_identity(os.host.identity_file)? else {
        return Ok(None);
    };
    let offer = offered_os_release(controller_dir, &running, os.host.manifests, env.release_key)?;
    Ok(offer.map(|offer| Offered { running, offer }))
}

fn prepare_offered(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    os: &OsUpdateEnv<'_>,
) -> Result<(), String> {
    let offered = offered(controller_dir, env)?;
    let ready = record(controller_dir).filter(OsUpdate::is_ready);
    let nothing_to_do = match (&offered, ready) {
        (Some(offered), Some(ready)) => offered.is(&ready),
        (None, None) => true,
        _ => false,
    };
    if nothing_to_do {
        return Ok(());
    }
    let Some(_host) = lock(controller_dir)? else {
        return Ok(());
    };
    if maintenance_mode(controller_dir) {
        return Ok(());
    }
    match offered {
        Some(offered) => write_offered(controller_dir, env, os, &offered),
        None => clear(controller_dir),
    }
}

pub(crate) fn write_offered(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    os: &OsUpdateEnv<'_>,
    Offered { running, offer }: &Offered,
) -> Result<(), String> {
    clear(controller_dir)?;
    let started_at = env.clock.now();
    write_to_spare_slot(controller_dir, env, os, running, offer, started_at).inspect_err(|error| {
        let _ = files::remove(&controller_dir.join(BUNDLE_FILE));
        let _ = write_result(
            controller_dir,
            &OsUpdateResult {
                os_version: offer.os_version,
                started_at,
                finished_at: env.clock.now(),
                outcome: OsUpdateOutcome::Failed {
                    error: error.clone(),
                },
            },
        );
        let _ = files::remove(&controller_dir.join(RECORD_FILE));
    })
}

fn write_to_spare_slot(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    os: &OsUpdateEnv<'_>,
    running: &OsIdentity,
    offer: &OsOffer,
    started_at: u64,
) -> Result<(), String> {
    let running_slot = os.slots.running()?;
    if running_slot.trial {
        return Ok(());
    }
    let bundle = &offer.files.bundle;
    let path = controller_dir.join(BUNDLE_FILE);
    require_space(env, bundle.file.size)?;
    clear_result(controller_dir)?;
    let enter = |step: OsUpdateStep, total: u64| {
        let update = OsUpdate {
            target_os_version: offer.os_version,
            target_build: offer.build.clone(),
            previous_os_version: running.os_version,
            started_at,
            step,
            step_started_at: env.clock.now(),
            step_progress: StepProgress { done: 0, total },
        };
        write_record(controller_dir, &update).map(|()| update)
    };

    let meter = |update: OsUpdate| {
        Meter::new(update.step_progress.total, move |done| {
            let mut update = update.clone();
            update.step_progress.done = done;
            let _ = write_record(controller_dir, &update);
        })
    };

    let downloading = enter(OsUpdateStep::Downloading, bundle.file.size)?;
    download(os.downloads, &bundle.file, &path, meter(downloading))?;

    let mut written = meter(enter(OsUpdateStep::Writing, PERCENT)?);
    os.slots
        .write_spare(&path, &bundle.slot_hash, &mut |done| written.set(done))?;
    files::remove(&path)?;
    files::sync();

    let slot = running_slot.slot.other();
    let ready = OsUpdateStep::ReadyToRestart {
        slot,
        interrupted_starts: 0,
        healthy_before: BTreeSet::new(),
    };
    enter(ready, 0).map(|_| ())
}

fn lock(controller_dir: &Path) -> Result<Option<HostLock>, String> {
    match HostLock::try_acquire(controller_dir, HostJob::OsUpdate) {
        Ok(host) => Ok(Some(host)),
        Err(HostLockError::Busy(_)) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn clear(controller_dir: &Path) -> Result<(), String> {
    files::remove(&controller_dir.join(BUNDLE_FILE))?;
    files::remove(&controller_dir.join(RECORD_FILE))
}

fn require_space(env: &InstallEnv<'_>, bundle_bytes: u64) -> Result<(), String> {
    let needed = bundle_bytes.saturating_add(UPDATE_HEADROOM_BYTES);
    let free = env.space.report()?.free_bytes;
    if free >= needed {
        return Ok(());
    }
    Err(format!(
        "not enough free space: {} MB needed, {} MB free",
        needed.div_ceil(MEGABYTE),
        free / MEGABYTE
    ))
}

fn download(
    downloads: &dyn Downloads,
    wanted: &OsFile,
    path: &Path,
    meter: Meter<'_>,
) -> Result<(), String> {
    let failed_download = |error: String| format!("could not download {}: {error}", wanted.url);
    let saved = Saved {
        source: downloads.open(&wanted.url).map_err(failed_download)?,
        file: File::create(path).map_err(failed("create", path))?,
        size: 0,
        limit: wanted.size,
        meter,
    };
    let received = describe_file(saved, wanted.url.clone())
        .map_err(|error| failed_download(error.to_string()))?;
    if received.size != wanted.size {
        return Err(failed_download(format!(
            "it ended after {} of {} bytes",
            received.size, wanted.size
        )));
    }
    if received.sha256 != wanted.sha256 {
        return Err(failed_download(
            "its SHA-256 is not the one in the OS manifest".to_string(),
        ));
    }
    Ok(())
}

struct Saved<'a> {
    source: Box<dyn Read>,
    file: File,
    size: u64,
    limit: u64,
    meter: Meter<'a>,
}

impl Read for Saved<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.source.read(buffer)?;
        self.size += read as u64;
        if self.size > self.limit {
            return Err(io::Error::other(format!(
                "it is larger than the {} bytes in the OS manifest",
                self.limit
            )));
        }
        self.file.write_all(&buffer[..read])?;
        self.meter.set(self.size);
        Ok(read)
    }
}

#[cfg(test)]
#[path = "os_update_tests.rs"]
pub(crate) mod tests;
