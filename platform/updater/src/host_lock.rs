//! The one host lock the Updater and the Archiver share (ADR-0049). Every job
//! that touches containers or Home stores holds it: an Update or rollback, a
//! Home backup, a Home restore. An Update waits for it; a backup that finds it
//! held is skipped.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

/// Lock file under the Controller directory. `nemu-core` does not mount it.
pub const HOST_LOCK_FILE: &str = "updater/host.lock";

/// The job holding the host lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostJob {
    /// An install or a rollback.
    Update,
    Backup,
    Restore,
}

impl HostJob {
    fn as_str(self) -> &'static str {
        match self {
            Self::Update => "update",
            Self::Backup => "backup",
            Self::Restore => "restore",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text.trim() {
            "update" => Some(Self::Update),
            "backup" => Some(Self::Backup),
            "restore" => Some(Self::Restore),
            _ => None,
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum HostLockError {
    /// Another job holds the lock. `None` when it has not said which yet.
    #[error("the host is busy")]
    Busy(Option<HostJob>),
    #[error("could not open the host lock: {0}")]
    Unavailable(String),
}

/// Held until dropped. The kernel releases it if the holder dies, so a crash
/// never leaves the host locked.
#[derive(Debug)]
pub struct HostLock {
    file: File,
}

impl HostLock {
    /// Waits until no other job holds the lock.
    pub fn acquire(controller_dir: &Path, job: HostJob) -> Result<Self, HostLockError> {
        let file = open(controller_dir)?;
        flock(&file, libc::LOCK_EX)
            .map_err(|error| HostLockError::Unavailable(error.to_string()))?;
        Self::held(file, job)
    }

    /// Takes the lock only if it is free now.
    pub fn try_acquire(controller_dir: &Path, job: HostJob) -> Result<Self, HostLockError> {
        let mut file = open(controller_dir)?;
        match flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
            Ok(()) => Self::held(file, job),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                let mut holder = String::new();
                let _ = file.read_to_string(&mut holder);
                Err(HostLockError::Busy(HostJob::parse(&holder)))
            }
            Err(error) => Err(HostLockError::Unavailable(error.to_string())),
        }
    }

    fn held(mut file: File, job: HostJob) -> Result<Self, HostLockError> {
        let write = |file: &mut File| -> std::io::Result<()> {
            file.set_len(0)?;
            file.seek(SeekFrom::Start(0))?;
            file.write_all(job.as_str().as_bytes())?;
            file.flush()
        };
        write(&mut file).map_err(|error| HostLockError::Unavailable(error.to_string()))?;
        Ok(Self { file })
    }
}

impl Drop for HostLock {
    fn drop(&mut self) {
        let _ = self.file.set_len(0);
        let _ = flock(&self.file, libc::LOCK_UN);
    }
}

fn lock_path(controller_dir: &Path) -> PathBuf {
    controller_dir.join(HOST_LOCK_FILE)
}

fn open(controller_dir: &Path) -> Result<File, HostLockError> {
    let path = lock_path(controller_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| HostLockError::Unavailable(error.to_string()))?;
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| HostLockError::Unavailable(error.to_string()))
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
    use std::sync::mpsc;
    use std::time::Duration;

    use super::{HostJob, HostLock, HostLockError};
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
}
