//! Taking a Home backup while the Home runs (ADR-0049).

use std::io::Write;

use updater::{HostJob, HostLock, HostLockError};

use crate::archive::{ArchiveError, ArchiveRelease, ArchiveWriter, HeaderFields, ServiceImage};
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
    /// The Controller's Ed25519 identity public key, which signs the archive.
    pub identity_key: [u8; 32],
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
    if let Err(error) = recover_interrupted_backup(host) {
        eprintln!("archiver: could not resume a service an earlier backup paused: {error}");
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
            identity_key: request.identity_key,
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
    let (_, bytes) = writer.finish(&mut |digest| core.sign_archive(digest))?;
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
    let copied = record_pause(host.controller_dir, service)
        .map_err(|error| BackupError::Failed(format!("could not record the pause: {error}")))
        .and_then(|()| host.runtime.pause(service).map_err(BackupError::Failed))
        .and_then(|()| {
            let copied = copy_store(payload, host.controller_dir, store).map_err(io_error);
            let resumed = resume(host, service).map_err(BackupError::Failed);
            copied.and(resumed)
        });
    if let Some(adapter) = store.adapter {
        let told = core.resumed_adapter(adapter).map_err(BackupError::Failed);
        copied?;
        return told;
    }
    copied
}

/// Names the service a backup has paused, until it runs again, so an
/// Archiver that dies in between resumes it when it next starts.
const PAUSED: &str = "archiver/paused-service";

fn record_pause(controller_dir: &std::path::Path, service: &str) -> std::io::Result<()> {
    let path = controller_dir.join(PAUSED);
    std::fs::create_dir_all(path.parent().expect("a parent"))?;
    let mut file = std::fs::File::create(&path)?;
    file.write_all(service.as_bytes())?;
    file.sync_all()
}

/// Unpauses `service` and forgets the pause.
fn resume(host: &Host<'_>, service: &str) -> Result<(), String> {
    host.runtime.unpause(service)?;
    match std::fs::remove_file(host.controller_dir.join(PAUSED)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("could not forget the pause: {error}")),
    }
}

/// Resumes a service a backup paused when the Archiver stopped before it
/// resumed it. Does nothing when no backup left one paused. The Archiver
/// runs it at start, and each backup before it pauses anything.
pub fn recover_interrupted_backup(host: &Host<'_>) -> Result<(), String> {
    match std::fs::read_to_string(host.controller_dir.join(PAUSED)) {
        Ok(service) => resume(host, service.trim()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn installed_release(controller_dir: &std::path::Path) -> Result<ArchiveRelease, BackupError> {
    let stored = updater::installed_release(controller_dir)
        .ok()
        .flatten()
        .ok_or(BackupError::ReleaseUnknown)?;
    Ok(ArchiveRelease {
        platform_version: stored.platform_version.ok_or(BackupError::ReleaseUnknown)?,
        services: stored
            .services
            .into_iter()
            .map(|image| ServiceImage {
                service: image.service,
                image: image.image,
                digest: image.digest,
            })
            .collect(),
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use updater::fakes::{FakeClock, FakeHealth, FakeRuntime};

    use super::{copy_paused, recover_interrupted_backup};
    use crate::database::Database;
    use crate::host::{CoreLink, Host};
    use crate::payload::PayloadWriter;
    use crate::stores::{Adapter, STORES};

    struct NoDatabase;

    impl Database for NoDatabase {
        fn dump(&self, _out: &mut dyn std::io::Write) -> Result<(), String> {
            unreachable!()
        }
        fn set_aside(&self) -> Result<(), String> {
            unreachable!()
        }
        fn load(&self, _input: &mut dyn std::io::Read) -> Result<(), String> {
            unreachable!()
        }
        fn migrate(&self) -> Result<(), String> {
            unreachable!()
        }
        fn bring_back(&self) -> Result<(), String> {
            unreachable!()
        }
        fn discard_set_aside(&self) -> Result<(), String> {
            unreachable!()
        }
    }

    struct QuietCore;

    impl CoreLink for QuietCore {
        fn block_device_management(&mut self) -> Result<(), String> {
            Ok(())
        }
        fn pausing_adapter(&mut self, _adapter: Adapter) -> Result<(), String> {
            Ok(())
        }
        fn resumed_adapter(&mut self, _adapter: Adapter) -> Result<(), String> {
            Ok(())
        }
        fn sign_archive(&mut self, _digest: &[u8; 32]) -> Result<[u8; 64], String> {
            unreachable!()
        }
    }

    fn controller_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nemu-archiver-pause-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("zigbee2mqtt")).unwrap();
        std::fs::write(dir.join("zigbee2mqtt/database.db"), b"devices").unwrap();
        dir
    }

    /// S3: an Archiver that dies while an adapter is paused resumes it when
    /// it next starts.
    #[test]
    fn an_adapter_left_paused_is_resumed_when_the_archiver_next_starts() {
        let dir = controller_dir("left");
        let runtime = FakeRuntime::new();
        let (database, health, clock) = (NoDatabase, FakeHealth::healthy(), FakeClock::at(1));
        let host = Host {
            controller_dir: &dir,
            runtime: &runtime,
            database: &database,
            health: &health,
            clock: &clock,
        };
        let zigbee = STORES
            .iter()
            .find(|store| store.name == "zigbee2mqtt")
            .unwrap();
        // The Archiver dies before it resumes the adapter.
        runtime.fail_next("unpause zigbee2mqtt");
        let mut payload = PayloadWriter::new(Vec::new());
        assert!(copy_paused(&host, &mut QuietCore, &mut payload, zigbee).is_err());
        assert_eq!(runtime.paused(), ["zigbee2mqtt"]);

        recover_interrupted_backup(&host).expect("recover");

        assert!(runtime.paused().is_empty(), "the adapter runs again");
        recover_interrupted_backup(&host).expect("a second recovery");
        assert_eq!(
            runtime
                .log()
                .iter()
                .filter(|call| call.starts_with("unpause"))
                .count(),
            2,
            "nothing is left to resume after the first recovery"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
