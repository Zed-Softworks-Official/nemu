use std::collections::BTreeSet;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::build_identity::decline_build;
use crate::files;
use crate::gate_service::{GateService, healthy_services};
use crate::host_lock::{HostJob, HostLock, HostLockError};
use crate::install::{CoreHealth, DATA_SERVICES, HEALTH_GATE_SECS, InstallEnv, maintenance_mode};
use crate::os_release::read_identity;
use crate::os_update::{
    self, FallBackReason, GateFailure, Offered, OsUpdate, OsUpdateEnv, OsUpdateOutcome,
    OsUpdateStep, TrialStart,
};
use crate::rollback::rollback_stuck;
use crate::system_slot::{RunningSlot, SystemSlot};
use crate::update::{self, Meter, StepProgress};

pub(crate) const GATE_ENDS_BEFORE_TRIAL_GUARD_SECS: u64 = 480;
const GATE_ENDS: Duration = Duration::from_secs(GATE_ENDS_BEFORE_TRIAL_GUARD_SECS);
const LOOK_EVERY: Duration = Duration::from_secs(1);
const TRY_AGAIN_AFTER: Duration = Duration::from_secs(5);
const SERVICES_START_WITHIN: Duration = Duration::from_secs(60);
const CONTROLLER_RESTARTS_WITHIN: Duration = Duration::from_secs(5 * 60);
const TRIED_AGAIN: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OsInstallRefusalReason {
    UpdateRunning,
    OsUpdateRunning,
    BackupRunning,
    RestoreRunning,
    RestartRunning,
    HostBusy,
    UpdateUnfinished,
    RollbackUnfinished,
    InMaintenance,
    Commissioning,
    CheckFailed,
    NothingToInstall,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsInstallRefusal {
    pub reason: Option<OsInstallRefusalReason>,
    pub message: String,
}

impl OsInstallRefusal {
    fn new(reason: OsInstallRefusalReason, message: impl Into<String>) -> Self {
        Self {
            reason: Some(reason),
            message: message.into(),
        }
    }

    fn nothing_to_install(message: &str) -> Self {
        Self::new(OsInstallRefusalReason::NothingToInstall, message)
    }
}

impl From<HostLockError> for OsInstallRefusal {
    fn from(error: HostLockError) -> Self {
        let reason = match &error {
            HostLockError::Busy(Some(HostJob::Update)) => OsInstallRefusalReason::UpdateRunning,
            HostLockError::Busy(Some(HostJob::OsUpdate)) => OsInstallRefusalReason::OsUpdateRunning,
            HostLockError::Busy(Some(HostJob::Backup)) => OsInstallRefusalReason::BackupRunning,
            HostLockError::Busy(Some(HostJob::Restore)) => OsInstallRefusalReason::RestoreRunning,
            HostLockError::Busy(Some(HostJob::Restart)) => OsInstallRefusalReason::RestartRunning,
            HostLockError::Busy(None) => OsInstallRefusalReason::HostBusy,
            HostLockError::Unavailable(message) => {
                return message.clone().into();
            }
        };
        Self::new(reason, error.to_string())
    }
}

impl From<String> for OsInstallRefusal {
    fn from(message: String) -> Self {
        Self {
            reason: None,
            message,
        }
    }
}

impl From<OsInstallRefusal> for String {
    fn from(refusal: OsInstallRefusal) -> Self {
        refusal.message
    }
}

fn refuse_if_blocked(
    controller_dir: &Path,
    health: &dyn CoreHealth,
) -> Result<(), OsInstallRefusal> {
    use OsInstallRefusalReason as Reason;
    let refused = |reason, message: &str| Err(OsInstallRefusal::new(reason, message));
    if os_update::trial_start_underway(controller_dir) {
        return refused(
            Reason::OsUpdateRunning,
            "an OS update is running, try again after it",
        );
    }
    if rollback_stuck(controller_dir) {
        return refused(Reason::RollbackUnfinished, "a Rollback is not finished yet");
    }
    if update::record(controller_dir).is_some() {
        return refused(
            Reason::UpdateUnfinished,
            "an Update that was cut off is not finished yet",
        );
    }
    if maintenance_mode(controller_dir) {
        return refused(Reason::InMaintenance, "the Home is in Maintenance mode");
    }
    if health.before_install().commissioning {
        return refused(Reason::Commissioning, "a device is being added");
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) enum InstallNow {
    Start(Box<Accepted>),
    WhenFree,
}

#[derive(Debug)]
pub(crate) struct Accepted {
    _host: HostLock,
    release: Release,
}

#[derive(Debug)]
enum Release {
    Ready(Ready),
    Offered(Offered),
}

#[derive(Debug)]
struct Ready {
    update: OsUpdate,
    slot: SystemSlot,
    interrupted_starts: u8,
    healthy_before: BTreeSet<GateService>,
}

fn release_to_install(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<Release, OsInstallRefusal> {
    let offered = os_update::offered(controller_dir, env)
        .map_err(|error| OsInstallRefusal::new(OsInstallRefusalReason::CheckFailed, error))?;
    match (Ready::read(controller_dir), offered) {
        (Some(ready), Some(offered)) if offered.is(&ready.update) => Ok(Release::Ready(ready)),
        (_, offered) => {
            os_update::clear(controller_dir)?;
            offered.map(Release::Offered).ok_or_else(|| {
                OsInstallRefusal::nothing_to_install("there is no OS release to install")
            })
        }
    }
}

pub(crate) fn accept_ready(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<Accepted, OsInstallRefusal> {
    let host = HostLock::try_acquire(controller_dir, HostJob::OsUpdate)?;
    refuse_if_blocked(controller_dir, env.health)?;
    match release_to_install(controller_dir, env)? {
        release @ Release::Ready(_) => Ok(Accepted {
            _host: host,
            release,
        }),
        Release::Offered(_) => Err(OsInstallRefusal::nothing_to_install(
            "the OS release that was ready is no longer the one offered",
        )),
    }
}

pub(crate) fn accept_now(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<InstallNow, OsInstallRefusal> {
    let host = match HostLock::try_acquire(controller_dir, HostJob::OsUpdate) {
        Ok(host) => Some(host),
        Err(HostLockError::Busy(Some(HostJob::OsUpdate))) => None,
        Err(error) => return Err(error.into()),
    };
    refuse_if_blocked(controller_dir, env.health)?;
    let install = match host {
        Some(host) => InstallNow::Start(Box::new(Accepted {
            _host: host,
            release: release_to_install(controller_dir, env)?,
        })),
        None => InstallNow::WhenFree,
    };
    os_update::clear_result(controller_dir)?;
    Ok(install)
}

pub(crate) fn install_remembered(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<(), String> {
    let already_answered = os_update::last_result(controller_dir).is_some();
    if already_answered {
        return Ok(());
    }
    match accept_now(controller_dir, env)? {
        InstallNow::Start(accepted) => accepted.install(controller_dir, env),
        InstallNow::WhenFree => Ok(()),
    }
}

impl Accepted {
    pub(crate) fn install(self, controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), String> {
        let os = env.os.as_ref().ok_or("this host does not run Nemu OS")?;
        let ready = match self.release {
            Release::Ready(ready) => ready,
            Release::Offered(offered) => {
                os_update::write_offered(controller_dir, env, os, &offered)?;
                match release_to_install(controller_dir, env)? {
                    Release::Ready(ready) => ready,
                    Release::Offered(_) => {
                        return Err("the OS release on offer was not written".to_string());
                    }
                }
            }
        };
        refuse_if_blocked(controller_dir, env.health)?;
        ready.install(controller_dir, env, os)
    }
}

impl Ready {
    fn read(controller_dir: &Path) -> Option<Self> {
        let update = os_update::record(controller_dir)?;
        let OsUpdateStep::ReadyToRestart {
            slot,
            interrupted_starts,
            ref healthy_before,
        } = update.step
        else {
            return None;
        };
        Some(Self {
            healthy_before: healthy_before.clone(),
            update,
            slot,
            interrupted_starts,
        })
    }

    fn install(
        self,
        controller_dir: &Path,
        env: &InstallEnv<'_>,
        os: &OsUpdateEnv<'_>,
    ) -> Result<(), String> {
        let begun = self.begin(os, env).and_then(|start| {
            os_update::clear_result(controller_dir)?;
            Ok(start)
        });
        match begun {
            Ok(start) => Trial {
                controller_dir,
                env,
                os,
                update: self.update,
                start,
            }
            .restart_into_spare(),
            Err(error) => {
                os_update::start_failed(
                    controller_dir,
                    &self.update,
                    error.clone(),
                    env.clock.now(),
                )?;
                Err(error)
            }
        }
    }

    fn begin(&self, os: &OsUpdateEnv<'_>, env: &InstallEnv<'_>) -> Result<TrialStart, String> {
        let running = os.slots.running()?;
        if running.trial || running.slot == self.slot {
            return Err("the OS release is not in the spare System slot".to_string());
        }
        let mut healthy_before = healthy_services(&env.health.before_install(), env.runtime);
        if !healthy_before.contains(&GateService::Docker) {
            return Err("Docker does not answer".to_string());
        }
        healthy_before.extend(&self.healthy_before);
        Ok(TrialStart {
            slot: self.slot,
            interrupted_starts: self.interrupted_starts,
            healthy_before,
        })
    }
}

pub(crate) fn resume(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), String> {
    let Some(os) = &env.os else {
        return Ok(());
    };
    if os_update::record_is_unreadable(controller_dir) {
        let _ = start_services(env);
    }
    let Some(update) = os_update::record(controller_dir) else {
        return Ok(());
    };
    let Some(start) = update.step.trial_start().cloned() else {
        return Ok(());
    };
    let _host =
        HostLock::acquire(controller_dir, HostJob::OsUpdate).map_err(|error| error.to_string())?;
    Trial {
        controller_dir,
        env,
        os,
        update,
        start,
    }
    .resume()
}

fn start_services(env: &InstallEnv<'_>) -> Result<Vec<String>, String> {
    let running = env.runtime.running()?;
    Ok(DATA_SERVICES
        .into_iter()
        .filter(|service| !running.iter().any(|name| name == service))
        .filter_map(|service| env.runtime.start(&[service]).err())
        .collect())
}

struct Trial<'a> {
    controller_dir: &'a Path,
    env: &'a InstallEnv<'a>,
    os: &'a OsUpdateEnv<'a>,
    update: OsUpdate,
    start: TrialStart,
}

impl Trial<'_> {
    fn resume(self) -> Result<(), String> {
        let falling_back = matches!(self.update.step, OsUpdateStep::FallingBack { .. });
        let running = match self.running_slot() {
            Ok(running) => running,
            Err(error) if self.runs_the_release() && !falling_back => {
                return self.fall_back(GateFailure::NotConfirmed { error });
            }
            Err(error) => return Err(error),
        };
        if running.slot == self.start.slot {
            self.resume_on_the_new_slot(running.trial)
        } else {
            self.resume_on_the_old_slot()
        }
    }

    fn resume_on_the_new_slot(self, trial: bool) -> Result<(), String> {
        if !trial {
            self.bring_services_back()?;
            return self.installed();
        }
        match &self.update.step {
            OsUpdateStep::FallingBack { reason, .. } => {
                let reason = reason.clone();
                self.fall_back(reason)
            }
            _ => self.check_health(),
        }
    }

    fn resume_on_the_old_slot(self) -> Result<(), String> {
        match &self.update.step {
            OsUpdateStep::Restarting { boot_id, .. } if *boot_id == self.os.boot.id()? => {
                self.restart_into_spare()
            }
            OsUpdateStep::Restarting { .. } => self.fell_back(FallBackReason::DidNotStart),
            OsUpdateStep::CheckingHealth(start) if start.interrupted_starts >= TRIED_AGAIN => {
                self.fell_back(FallBackReason::Interrupted)
            }
            OsUpdateStep::CheckingHealth(start) => {
                let interrupted_starts = start.interrupted_starts + 1;
                self.wait_for_another_start(interrupted_starts)
            }
            OsUpdateStep::FallingBack { reason, .. } => {
                let reason = FallBackReason::Gate(reason.clone());
                self.fell_back(reason)
            }
            _ => {
                let interrupted_starts = self.start.interrupted_starts;
                self.wait_for_another_start(interrupted_starts)
            }
        }
    }

    fn running_slot(&self) -> Result<RunningSlot, String> {
        loop {
            let _ = start_services(self.env);
            match self.os.slots.running() {
                Ok(running) => return Ok(running),
                Err(error) if self.os.boot.uptime() >= GATE_ENDS => return Err(error),
                Err(_) => self.os.boot.sleep(TRY_AGAIN_AFTER),
            }
        }
    }

    fn runs_the_release(&self) -> bool {
        read_identity(self.os.host.identity_file)
            .ok()
            .flatten()
            .is_some_and(|running| running.build == self.update.target_build)
    }

    fn restart_into_spare(mut self) -> Result<(), String> {
        let error = match self.ask_to_restart_into_spare() {
            Ok(()) => self.still_running(),
            Err(error) => error,
        };
        let failed_at = self.env.clock.now();
        if let Err(error) = self.enter(OsUpdateStep::StoppingServices(self.start.clone()), 0) {
            eprintln!("updater: {error}");
        }
        os_update::note_failed_start(self.controller_dir, failed_at);
        let brought_back = self.bring_services_back();
        let outcome = OsUpdateOutcome::Failed {
            error: error.clone(),
        };
        os_update::write_result(self.controller_dir, &self.update.ended(outcome, failed_at))?;
        brought_back?;
        os_update::clear(self.controller_dir)?;
        Err(error)
    }

    fn ask_to_restart_into_spare(&mut self) -> Result<(), String> {
        let boot_id = self.os.boot.id()?;
        self.enter(OsUpdateStep::StoppingServices(self.start.clone()), 0)?;
        self.env.runtime.stop(&DATA_SERVICES)?;
        self.enter(
            OsUpdateStep::Restarting {
                start: self.start.clone(),
                boot_id,
            },
            0,
        )?;
        self.os.slots.restart_into_spare()
    }

    fn still_running(&self) -> String {
        self.os.boot.sleep(CONTROLLER_RESTARTS_WITHIN);
        "the Controller did not restart".to_string()
    }

    fn check_health(mut self) -> Result<(), String> {
        self.enter(
            OsUpdateStep::CheckingHealth(self.start.clone()),
            HEALTH_GATE_SECS,
        )?;
        if let Err(service) = self.wait_for_health() {
            return self.fall_back(GateFailure::Unhealthy { service });
        }
        files::sync();
        match self.os.slots.confirm() {
            Err(error) if self.os.slots.running().map_or(true, |slot| slot.trial) => {
                self.fall_back(GateFailure::NotConfirmed { error })
            }
            _ => self.installed(),
        }
    }

    fn wait_for_health(&self) -> Result<(), GateService> {
        let mut progress = Meter::new(HEALTH_GATE_SECS, |done| {
            let mut update = self.update.clone();
            update.step_progress.done = done;
            let _ = os_update::write_record(self.controller_dir, &update);
        });
        let mut missing = GateService::Updater;
        let mut healthy_since = None;
        let mut services_start = false;
        loop {
            services_start = services_start || start_services(self.env).is_ok_and(|e| e.is_empty());
            let asked_at = self.os.boot.uptime();
            let view = self.env.health.during_gate(asked_at.as_secs());
            let healthy = healthy_services(&view, self.env.runtime);
            let now = self.os.boot.uptime();
            match self.start.healthy_before.difference(&healthy).next() {
                Some(service) => {
                    missing = *service;
                    healthy_since = None;
                    progress.set(0);
                }
                None => {
                    let seconds = (now - *healthy_since.get_or_insert(now)).as_secs();
                    progress.set(seconds);
                    if seconds >= HEALTH_GATE_SECS {
                        return Ok(());
                    }
                }
            }
            if now >= GATE_ENDS {
                return Err(missing);
            }
            self.os.boot.sleep(LOOK_EVERY);
        }
    }

    fn fall_back(mut self, reason: GateFailure) -> Result<(), String> {
        eprintln!("updater: the OS release failed its health gate: {reason:?}");
        let falling_back = OsUpdateStep::FallingBack {
            start: self.start.clone(),
            reason,
        };
        let recorded = self.enter(falling_back, 0);
        let stopped = self.env.runtime.stop(&DATA_SERVICES);
        for error in [recorded, stopped].into_iter().filter_map(Result::err) {
            eprintln!("updater: {error}");
        }
        self.os.slots.restart()?;
        Err(self.still_running())
    }

    fn bring_services_back(&self) -> Result<(), String> {
        let give_up = self.os.boot.uptime() + SERVICES_START_WITHIN;
        loop {
            let failures = start_services(self.env);
            let all_run = failures.as_ref().is_ok_and(Vec::is_empty);
            if all_run || self.os.boot.uptime() >= give_up {
                for error in failures? {
                    eprintln!("updater: {error}");
                }
                return Ok(());
            }
            self.os.boot.sleep(TRY_AGAIN_AFTER);
        }
    }

    fn wait_for_another_start(mut self, interrupted_starts: u8) -> Result<(), String> {
        self.bring_services_back()?;
        let ready = OsUpdateStep::ReadyToRestart {
            slot: self.start.slot,
            interrupted_starts,
            healthy_before: self.start.healthy_before.clone(),
        };
        self.enter(ready, 0)
    }

    fn fell_back(self, reason: FallBackReason) -> Result<(), String> {
        self.bring_services_back()?;
        decline_build(self.controller_dir, &self.update.target_build)?;
        self.finish(OsUpdateOutcome::FellBack { reason })
    }

    fn installed(&self) -> Result<(), String> {
        self.finish(OsUpdateOutcome::Installed)
    }

    fn finish(&self, outcome: OsUpdateOutcome) -> Result<(), String> {
        let result = self.update.ended(outcome, self.env.clock.now());
        os_update::write_result(self.controller_dir, &result)?;
        os_update::clear(self.controller_dir)
    }

    fn enter(&mut self, step: OsUpdateStep, total: u64) -> Result<(), String> {
        self.update.step = step;
        self.update.step_started_at = self.env.clock.now();
        self.update.step_progress = StepProgress { done: 0, total };
        os_update::write_record(self.controller_dir, &self.update)
    }
}

#[cfg(test)]
#[path = "os_trial_tests.rs"]
mod tests;
