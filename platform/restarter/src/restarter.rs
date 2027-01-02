use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use updater::{HostJob, HostLock, HostLockError};

use crate::host::{Answer, Host, Reading};
use crate::policy;
use crate::service::Service;

const STATE_FILE: &str = "restarter/state.json";
pub const RESTART_WINDOW: Duration = Duration::from_secs(120);
const PROBE_EVERY: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    Owner,
    Automatic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Outcome {
    Running,
    Worked { finished_at: u64 },
    Failed { finished_at: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Latest {
    pub trigger: Trigger,
    pub started_at: u64,
    #[serde(flatten)]
    pub outcome: Outcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub latest: Latest,
    #[serde(default)]
    pub attempts: u8,
}

impl Record {
    pub fn gave_up(&self) -> bool {
        policy::wait_before(self.attempts).is_none()
            && matches!(self.latest.outcome, Outcome::Failed { .. })
    }

    fn finish(&mut self, outcome: Outcome) {
        self.latest.outcome = outcome;
        if matches!(outcome, Outcome::Worked { .. }) {
            self.attempts = 0;
        }
    }
}

pub type Records = BTreeMap<Service, Record>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Accepted {
    Started,
    Joined,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    NotManual,
    UpdateRunning,
    OsUpdateRunning,
    BackupRunning,
    RestoreRunning,
    InMaintenance,
    RestartRunning,
    Failed(String),
}

pub struct Restarter {
    dir: PathBuf,
    host: Box<dyn Host>,
    records: Mutex<Records>,
}

impl Restarter {
    pub fn open(dir: impl Into<PathBuf>, host: Box<dyn Host>) -> Self {
        let dir = dir.into();
        let mut records = read_records(&dir);
        while let Some((&interrupted, record)) = records
            .iter_mut()
            .find(|(_, record)| record.latest.outcome == Outcome::Running)
        {
            record.finish(settle(host.as_ref(), answers(host.as_ref(), interrupted)));
            save_records(&dir, &records);
        }
        Self {
            dir,
            host,
            records: Mutex::new(records),
        }
    }

    pub fn records(&self) -> Records {
        self.locked().clone()
    }

    pub fn restart(
        self: &Arc<Self>,
        service: Service,
        trigger: Trigger,
    ) -> Result<Accepted, Refusal> {
        if trigger == Trigger::Owner && !service.row().manual {
            return Err(Refusal::NotManual);
        }
        let mut records = self.locked();
        match running(&records) {
            Some(running) if running == service => return Ok(Accepted::Joined),
            Some(_) => return Err(Refusal::RestartRunning),
            None => {}
        }
        let lock = self.take_host()?;
        let attempts = match trigger {
            Trigger::Owner => 0,
            Trigger::Automatic => records
                .get(&service)
                .map_or(0, |record| record.attempts)
                .saturating_add(1),
        };
        records.insert(
            service,
            Record {
                latest: Latest {
                    trigger,
                    started_at: self.host.unix_time(),
                    outcome: Outcome::Running,
                },
                attempts,
            },
        );
        save_records(&self.dir, &records);
        let restarter = Arc::clone(self);
        std::thread::spawn(move || restarter.carry_out(service, lock));
        Ok(Accepted::Started)
    }

    pub(crate) fn host(&self) -> &dyn Host {
        self.host.as_ref()
    }

    pub(crate) fn must_wait(&self) -> bool {
        !matches!(
            HostLock::look(&self.dir),
            Ok(()) | Err(HostLockError::Busy(Some(HostJob::Restart)))
        ) || updater::maintenance_mode(&self.dir)
    }

    pub(crate) fn forget_attempts(
        &self,
        readings: &BTreeMap<Service, Reading>,
        records_before: &Records,
    ) {
        let mut records = self.locked();
        let mut changed = false;
        for (service, record) in records.iter_mut() {
            let answers = readings
                .get(service)
                .is_some_and(|reading| reading.answers == Answer::Yes);
            let read_outside_a_restart = record.latest.outcome != Outcome::Running
                && records_before.get(service) == Some(&*record);
            if answers && record.attempts > 0 && read_outside_a_restart {
                eprintln!("restarter: {service:?} answers again");
                record.attempts = 0;
                changed = true;
            }
        }
        if changed {
            save_records(&self.dir, &records);
        }
    }

    fn take_host(&self) -> Result<HostLock, Refusal> {
        let lock =
            HostLock::try_acquire(&self.dir, HostJob::Restart).map_err(|error| match error {
                HostLockError::Busy(Some(HostJob::Update)) => Refusal::UpdateRunning,
                HostLockError::Busy(Some(HostJob::OsUpdate)) => Refusal::OsUpdateRunning,
                HostLockError::Busy(Some(HostJob::Backup)) => Refusal::BackupRunning,
                HostLockError::Busy(Some(HostJob::Restore)) => Refusal::RestoreRunning,
                HostLockError::Busy(Some(HostJob::Restart)) => Refusal::RestartRunning,
                HostLockError::Busy(None) => {
                    Refusal::Failed("another job is running on the host".to_string())
                }
                HostLockError::Unavailable(message) => Refusal::Failed(message),
            })?;
        if updater::maintenance_mode(&self.dir) {
            return Err(Refusal::InMaintenance);
        }
        Ok(lock)
    }

    fn carry_out(&self, service: Service, lock: HostLock) {
        let host = self.host.as_ref();
        let deadline = host.uptime() + RESTART_WINDOW;
        let worked = match host.restart(service, RESTART_WINDOW) {
            Ok(()) => answers_by(host, service, deadline),
            Err(error) => {
                eprintln!("restarter: could not restart {service:?}: {error}");
                false
            }
        };
        let outcome = settle(host, worked);
        eprintln!("restarter: restarted {service:?}: {outcome:?}");
        let mut records = self.locked();
        if let Some(record) = records.get_mut(&service) {
            record.finish(outcome);
            if record.gave_up() {
                eprintln!("restarter: no more automatic restarts of {service:?} until it answers");
            }
        }
        save_records(&self.dir, &records);
        drop(lock);
    }

    fn locked(&self) -> MutexGuard<'_, Records> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub(crate) fn running(records: &Records) -> Option<Service> {
    records
        .iter()
        .find(|(_, record)| record.latest.outcome == Outcome::Running)
        .map(|(service, _)| *service)
}

fn answers(host: &dyn Host, service: Service) -> bool {
    host.read(&[service])
        .get(&service)
        .is_some_and(|reading| reading.answers == Answer::Yes)
}

fn answers_by(host: &dyn Host, service: Service, deadline: Duration) -> bool {
    loop {
        if answers(host, service) && host.uptime() <= deadline {
            return true;
        }
        let Some(left) = deadline
            .checked_sub(host.uptime())
            .filter(|left| !left.is_zero())
        else {
            return false;
        };
        host.sleep(left.min(PROBE_EVERY));
    }
}

fn settle(host: &dyn Host, worked: bool) -> Outcome {
    let finished_at = host.unix_time();
    if worked {
        Outcome::Worked { finished_at }
    } else {
        Outcome::Failed { finished_at }
    }
}

fn read_records(dir: &Path) -> Records {
    let saved: BTreeMap<String, Value> = std::fs::read(dir.join(STATE_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    saved
        .into_iter()
        .filter_map(|(service, record)| {
            Some((
                serde_json::from_value(Value::String(service)).ok()?,
                serde_json::from_value(record).ok()?,
            ))
        })
        .collect()
}

fn save_records(dir: &Path, records: &Records) {
    let path = dir.join(STATE_FILE);
    let staged = path.with_extension("next");
    let save = || -> io::Result<()> {
        std::fs::create_dir_all(path.parent().expect("a parent"))?;
        let mut file = std::fs::File::create(&staged)?;
        file.write_all(&serde_json::to_vec(records).map_err(io::Error::other)?)?;
        file.sync_all()?;
        std::fs::rename(&staged, &path)
    };
    if let Err(error) = save() {
        eprintln!("restarter: could not save the latest restarts: {error}");
    }
}
