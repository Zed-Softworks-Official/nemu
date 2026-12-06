//! Taking a Home backup while the Home runs (ADR-0049).

use std::io::Write;

use updater::{HostJob, HostLock, HostLockError};

use crate::archive::{ArchiveError, ArchiveRelease, ArchiveWriter, HeaderFields};
use crate::host::{CoreLink, Host};
use crate::keys::BackupPublicKey;
use crate::payload::PayloadWriter;
use crate::stores::{STORES, Store, copy_store};

/// A backup fails once its archive passes this size.
pub const SIZE_CAP: u64 = 4 * 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct BackupRequest {
    pub key: BackupPublicKey,
    pub controller_id: String,
    /// The key generation wrapped to the Recovery Key, for the header.
    pub recovery_wrap: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSummary {
    pub bytes: u64,
    pub created_at: u64,
    pub key_generation: u32,
    pub platform_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BackupError {
    /// Skipped: an Update holds the host lock.
    #[error("skipped: Update running")]
    UpdateRunning,
    /// Another backup or a restore holds the host lock.
    #[error("another backup or restore is running")]
    Busy,
    /// A rollback that could not finish holds Maintenance mode.
    #[error("the Home is in Maintenance mode")]
    InMaintenance,
    #[error("the backup is larger than {0} bytes")]
    TooLarge(u64),
    #[error("the installed Release is not known")]
    ReleaseUnknown,
    #[error("{0}")]
    Failed(String),
}

impl From<ArchiveError> for BackupError {
    fn from(error: ArchiveError) -> Self {
        match error {
            ArchiveError::TooLarge(cap) => Self::TooLarge(cap),
            other => Self::Failed(other.to_string()),
        }
    }
}

/// Streams an encrypted Home backup to `out`. Device management is blocked
/// and each adapter is paused only while its store is copied. Nothing
/// plaintext touches the disk.
pub fn backup(
    host: &Host<'_>,
    request: &BackupRequest,
    core: &mut dyn CoreLink,
    out: &mut dyn Write,
    cap: u64,
) -> Result<BackupSummary, BackupError> {
    let _lock =
        HostLock::try_acquire(host.controller_dir, HostJob::Backup).map_err(
            |error| match error {
                HostLockError::Busy(Some(HostJob::Update)) => BackupError::UpdateRunning,
                HostLockError::Busy(_) => BackupError::Busy,
                HostLockError::Unavailable(message) => BackupError::Failed(message),
            },
        )?;
    if updater::maintenance_mode(host.controller_dir) {
        return Err(BackupError::InMaintenance);
    }
    let release = installed_release(host.controller_dir)?;
    let platform_version = release.platform_version.clone();
    let created_at = host.clock.now();
    core.block_device_management()
        .map_err(BackupError::Failed)?;

    let writer = ArchiveWriter::start(
        out,
        HeaderFields {
            release,
            created_at,
            controller_id: request.controller_id.clone(),
            recovery_wrap: request.recovery_wrap.clone(),
        },
        &request.key,
        cap,
    )?;
    let mut payload = PayloadWriter::new(writer);
    let mut dump = Remembering {
        inner: payload.dump(DATABASE_ENTRY).map_err(io_error)?,
        failed: None,
    };
    if let Err(message) = host.database.dump(&mut dump) {
        return Err(dump
            .failed
            .map_or(BackupError::Failed(message), BackupError::from));
    }
    dump.inner.end().map_err(io_error)?;
    for store in STORES {
        copy_paused(host, core, &mut payload, store)?;
    }
    let writer = payload.finish().map_err(io_error)?;
    let (_, bytes) = writer.finish()?;
    Ok(BackupSummary {
        bytes,
        created_at,
        key_generation: request.key.generation,
        platform_version,
    })
}

/// The payload entry holding the database dump.
pub(crate) const DATABASE_ENTRY: &str = "postgres";

/// Copies one store, its service paused for just that long. The service is
/// resumed, and Core told, however the copy ends.
fn copy_paused<W: Write>(
    host: &Host<'_>,
    core: &mut dyn CoreLink,
    payload: &mut PayloadWriter<W>,
    store: &Store,
) -> Result<(), BackupError> {
    if !host.controller_dir.join(store.dir).exists() {
        return Ok(());
    }
    let Some(service) = store.service else {
        return copy_store(payload, host.controller_dir, store).map_err(io_error);
    };
    if let Some(adapter) = store.adapter {
        core.pausing_adapter(adapter).map_err(BackupError::Failed)?;
    }
    let copied = host
        .runtime
        .pause(service)
        .map_err(BackupError::Failed)
        .and_then(|()| {
            let copied = copy_store(payload, host.controller_dir, store).map_err(io_error);
            let resumed = host.runtime.unpause(service).map_err(BackupError::Failed);
            copied.and(resumed)
        });
    if let Some(adapter) = store.adapter {
        let told = core.resumed_adapter(adapter).map_err(BackupError::Failed);
        copied?;
        return told;
    }
    copied
}

fn installed_release(controller_dir: &std::path::Path) -> Result<ArchiveRelease, BackupError> {
    let stored = updater::installed_release(controller_dir)
        .ok()
        .flatten()
        .ok_or(BackupError::ReleaseUnknown)?;
    Ok(ArchiveRelease {
        platform_version: stored.platform_version.ok_or(BackupError::ReleaseUnknown)?,
        services: stored.services,
    })
}

fn io_error(error: std::io::Error) -> BackupError {
    ArchiveError::from_io(&error).into()
}

/// Keeps the archive's own error, such as the size cap, when the database
/// tool reports only that its output failed.
struct Remembering<W: Write> {
    inner: W,
    failed: Option<ArchiveError>,
}

impl<W: Write> Write for Remembering<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.inner.write(bytes).inspect_err(|error| {
            self.failed
                .get_or_insert_with(|| ArchiveError::from_io(error));
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}
