use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

use crate::os_update;

pub const HOST_LOCK_FILE: &str = "updater/host.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostJob {
    Update,
    OsUpdate,
    Backup,
    Restore,
    Restart,
}

impl HostJob {
    fn as_str(self) -> &'static str {
        match self {
            Self::Update => "update",
            Self::OsUpdate => "osUpdate",
            Self::Backup => "backup",
            Self::Restore => "restore",
            Self::Restart => "restart",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text.trim() {
            "update" => Some(Self::Update),
            "osUpdate" => Some(Self::OsUpdate),
            "backup" => Some(Self::Backup),
            "restore" => Some(Self::Restore),
            "restart" => Some(Self::Restart),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum HostLockError {
    #[error("{}", describe(.0))]
    Busy(Option<HostJob>),
    #[error("could not open the host lock: {0}")]
    Unavailable(String),
}

fn describe(holder: &Option<HostJob>) -> &'static str {
    match holder {
        Some(HostJob::Update) => "an Update is running",
        Some(HostJob::OsUpdate) => "an OS update is running, try again after it",
        Some(HostJob::Backup) => "a Home backup is running",
        Some(HostJob::Restore) => "a Home restore is running",
        Some(HostJob::Restart) => "a service is being restarted",
        None => "another job is running on the host",
    }
}

#[derive(Debug)]
pub struct HostLock {
    file: File,
}

impl HostLock {
    pub fn acquire(controller_dir: &Path, job: HostJob) -> Result<Self, HostLockError> {
        let file = open(controller_dir)?;
        keep_for_trial_start(controller_dir, job)?;
        flock(&file, libc::LOCK_EX).map_err(unavailable)?;
        Self::held(controller_dir, file, job)
    }

    pub fn try_acquire(controller_dir: &Path, job: HostJob) -> Result<Self, HostLockError> {
        let file = open(controller_dir)?;
        while !try_flock(&file, libc::LOCK_EX)? {
            let only_a_look_has_it = try_flock(&file, libc::LOCK_SH)?;
            if !only_a_look_has_it {
                return Err(HostLockError::Busy(holder(file)));
            }
            flock(&file, libc::LOCK_UN).map_err(unavailable)?;
            std::thread::yield_now();
        }
        Self::held(controller_dir, file, job)
    }

    pub fn look(controller_dir: &Path) -> Result<(), HostLockError> {
        let file = open(controller_dir)?;
        if !try_flock(&file, libc::LOCK_SH)? {
            Err(HostLockError::Busy(holder(file)))
        } else if os_update::trial_start_underway(controller_dir) {
            Err(HostLockError::Busy(Some(HostJob::OsUpdate)))
        } else {
            Ok(())
        }
    }

    fn held(controller_dir: &Path, mut file: File, job: HostJob) -> Result<Self, HostLockError> {
        keep_for_trial_start(controller_dir, job)?;
        let write = |file: &mut File| -> std::io::Result<()> {
            file.set_len(0)?;
            file.seek(SeekFrom::Start(0))?;
            file.write_all(job.as_str().as_bytes())?;
            file.flush()
        };
        write(&mut file).map_err(unavailable)?;
        Ok(Self { file })
    }
}

impl Drop for HostLock {
    fn drop(&mut self) {
        let _ = self.file.set_len(0);
        let _ = flock(&self.file, libc::LOCK_UN);
    }
}

fn keep_for_trial_start(controller_dir: &Path, job: HostJob) -> Result<(), HostLockError> {
    if job != HostJob::OsUpdate && os_update::trial_start_underway(controller_dir) {
        return Err(HostLockError::Busy(Some(HostJob::OsUpdate)));
    }
    Ok(())
}

fn lock_path(controller_dir: &Path) -> PathBuf {
    controller_dir.join(HOST_LOCK_FILE)
}

fn open(controller_dir: &Path) -> Result<File, HostLockError> {
    let path = lock_path(controller_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(unavailable)?;
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(unavailable)
}

fn unavailable(error: std::io::Error) -> HostLockError {
    HostLockError::Unavailable(error.to_string())
}

fn holder(mut file: File) -> Option<HostJob> {
    let mut holder = String::new();
    let _ = file.read_to_string(&mut holder);
    HostJob::parse(&holder)
}

fn try_flock(file: &File, operation: libc::c_int) -> Result<bool, HostLockError> {
    match flock(file, operation | libc::LOCK_NB) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(unavailable(error)),
    }
}

fn flock(file: &File, operation: libc::c_int) -> std::io::Result<()> {
    // SAFETY: the descriptor belongs to `file`, which outlives the call.
    let rc = unsafe { libc::flock(file.as_raw_fd(), operation) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    use super::{HOST_LOCK_FILE, HostJob, HostLock, HostLockError};
    use crate::test_support::TempHome;

    #[test]
    fn a_held_lock_names_its_job_to_the_next_one() {
        let home = TempHome::new();
        let update = HostLock::acquire(home.path(), HostJob::Update).expect("update");

        assert_eq!(
            HostLock::try_acquire(home.path(), HostJob::Backup).unwrap_err(),
            HostLockError::Busy(Some(HostJob::Update))
        );

        drop(update);
        HostLock::try_acquire(home.path(), HostJob::Backup).expect("free once released");
    }

    #[test]
    fn a_waiting_job_starts_once_the_holder_releases() {
        let home = TempHome::new();
        let backup = HostLock::acquire(home.path(), HostJob::Backup).expect("backup");
        let (started, waited) = mpsc::channel();
        let dir = home.path().to_path_buf();
        let waiter = std::thread::spawn(move || {
            let _update = HostLock::acquire(&dir, HostJob::Update).expect("update");
            started.send(()).unwrap();
        });

        assert!(waited.recv_timeout(Duration::from_millis(200)).is_err());
        drop(backup);
        waited
            .recv_timeout(Duration::from_secs(5))
            .expect("update starts after the backup");
        waiter.join().unwrap();
    }

    #[test]
    fn a_look_names_the_job_that_holds_the_lock() {
        let home = TempHome::new();
        assert_eq!(HostLock::look(home.path()), Ok(()));

        let backup = HostLock::acquire(home.path(), HostJob::Backup).expect("backup");
        assert_eq!(
            HostLock::look(home.path()),
            Err(HostLockError::Busy(Some(HostJob::Backup)))
        );
        std::fs::write(home.path().join(HOST_LOCK_FILE), "defragment").unwrap();
        assert_eq!(HostLock::look(home.path()), Err(HostLockError::Busy(None)));

        drop(backup);
        assert_eq!(HostLock::look(home.path()), Ok(()));
    }

    #[test]
    fn a_job_that_died_with_the_lock_does_not_look_busy() {
        let home = TempHome::new();
        drop(HostLock::acquire(home.path(), HostJob::Backup).expect("backup"));
        std::fs::write(home.path().join(HOST_LOCK_FILE), "backup").unwrap();

        assert_eq!(HostLock::look(home.path()), Ok(()));
    }

    #[test]
    fn looking_never_makes_a_job_find_the_lock_taken() {
        let home = TempHome::new();
        drop(HostLock::acquire(home.path(), HostJob::Update).expect("update"));
        let looking = AtomicBool::new(true);

        std::thread::scope(|scope| {
            scope.spawn(|| {
                while looking.load(Ordering::Relaxed) {
                    let _ = HostLock::look(home.path());
                }
            });
            let taken = (0..5_000)
                .filter(|_| HostLock::try_acquire(home.path(), HostJob::Backup).is_err())
                .count();
            looking.store(false, Ordering::Relaxed);
            assert_eq!(taken, 0);
        });
    }
}
