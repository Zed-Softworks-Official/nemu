use std::io::Write;
use std::path::Path;

use updater::{HostJob, HostLock, HostLockError};

use crate::archive::{ArchiveError, ArchiveRelease, ArchiveWriter, HeaderFields, ServiceImage};
use crate::host::{CoreLink, Host};
use crate::keys::BackupPublicKey;
use crate::payload::PayloadWriter;
use crate::stores::{STORES, Store, copy_store};

pub const SIZE_CAP: u64 = 4 * 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct BackupRequest {
    pub key: BackupPublicKey,
    pub controller_id: String,
    pub identity_key: [u8; 32],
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
    #[error("skipped: Update running")]
    UpdateRunning,
    #[error("skipped: OS update running")]
    OsUpdateRunning,
    #[error("another backup, restore or Service restart is running")]
    Busy,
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
                HostLockError::Busy(Some(HostJob::OsUpdate)) => BackupError::OsUpdateRunning,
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

pub(crate) const DATABASE_ENTRY: &str = "postgres";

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
    let copied = hold(host, service)
        .map_err(BackupError::Failed)
        .and_then(|()| {
            let copied = copy_store(payload, host.controller_dir, store).map_err(io_error);
            let released = recover_interrupted_backup(host).map_err(BackupError::Failed);
            copied.and(released)
        });
    if let Some(adapter) = store.adapter {
        let told = core.resumed_adapter(adapter).map_err(BackupError::Failed);
        copied?;
        return told;
    }
    copied
}

const HELD: &str = "archiver/paused-service";
const STOPPED: &str = "stopped ";

fn hold(host: &Host<'_>, service: &str) -> Result<(), String> {
    record_hold(host.controller_dir, service)?;
    if host.runtime.pause(service).is_ok() {
        return Ok(());
    }
    record_hold(host.controller_dir, &format!("{STOPPED}{service}"))?;
    host.runtime.stop(&[service]).inspect_err(|_| {
        let _ = recover_interrupted_backup(host);
    })
}

fn record_hold(controller_dir: &Path, held: &str) -> Result<(), String> {
    let path = controller_dir.join(HELD);
    let staged = path.with_extension("next");
    std::fs::create_dir_all(path.parent().expect("a parent"))
        .and_then(|()| std::fs::File::create(&staged))
        .and_then(|mut file| {
            file.write_all(held.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&staged, &path))
        .map_err(|error| format!("could not record the pause: {error}"))
}

fn release(host: &Host<'_>, held: &str) -> Result<(), String> {
    if let Some(service) = held.strip_prefix(STOPPED) {
        return host.runtime.start(&[service]);
    }
    host.runtime
        .unpause(held)
        .or_else(|error| host.runtime.start(&[held]).map_err(|_| error))
}

pub fn recover_interrupted_backup(host: &Host<'_>) -> Result<(), String> {
    let path = host.controller_dir.join(HELD);
    let held = match std::fs::read_to_string(&path) {
        Ok(held) => held,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    release(host, held.trim())?;
    std::fs::remove_file(&path).map_err(|error| format!("could not forget the pause: {error}"))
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

    use super::{BackupError, copy_paused, record_hold, recover_interrupted_backup};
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

    fn with_host(label: &str, check: impl FnOnce(&Host<'_>, &FakeRuntime)) {
        let dir = controller_dir(label);
        let runtime = FakeRuntime::new();
        let (database, health, clock) = (NoDatabase, FakeHealth::healthy(), FakeClock::at(1));
        let host = Host {
            controller_dir: &dir,
            runtime: &runtime,
            database: &database,
            health: &health,
            clock: &clock,
        };
        check(&host, &runtime);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn copy_zigbee(host: &Host<'_>) -> Result<Vec<u8>, BackupError> {
        let zigbee = STORES
            .iter()
            .find(|store| store.name == "zigbee2mqtt")
            .unwrap();
        let mut copy = Vec::new();
        copy_paused(
            host,
            &mut QuietCore,
            &mut PayloadWriter::new(&mut copy),
            zigbee,
        )?;
        Ok(copy)
    }

    #[test]
    fn an_adapter_left_paused_is_resumed_when_the_archiver_next_starts() {
        with_host("left", |host, runtime| {
            runtime.fail_next("unpause zigbee2mqtt");
            assert!(copy_zigbee(host).is_err());
            assert_eq!(runtime.paused(), ["zigbee2mqtt"]);

            recover_interrupted_backup(host).expect("recover");

            assert!(runtime.paused().is_empty(), "the adapter runs again");
            let calls = runtime.log().len();
            recover_interrupted_backup(host).expect("a second recovery");
            assert_eq!(runtime.log().len(), calls, "nothing is left to resume");
        });
    }

    #[test]
    fn an_adapter_that_keeps_restarting_is_stopped_for_the_copy_and_started_again() {
        with_host("restarting", |host, runtime| {
            runtime.fail_next("pause zigbee2mqtt");

            let copy = copy_zigbee(host).expect("the copy");

            assert!(copy.windows(7).any(|bytes| bytes == b"devices"));
            assert_eq!(
                runtime.log(),
                ["pause zigbee2mqtt", "stop zigbee2mqtt", "start zigbee2mqtt"]
            );
            let calls = runtime.log().len();
            recover_interrupted_backup(host).expect("a later recovery");
            assert_eq!(runtime.log().len(), calls, "nothing is left to start");
        });
    }

    #[test]
    fn an_adapter_left_stopped_is_started_when_the_archiver_next_starts() {
        with_host("stopped", |host, runtime| {
            runtime.fail_next("pause zigbee2mqtt");
            runtime.fail_next("start zigbee2mqtt");
            assert!(copy_zigbee(host).is_err());
            assert_eq!(runtime.stopped(), ["zigbee2mqtt"]);

            recover_interrupted_backup(host).expect("recover");

            assert!(runtime.stopped().is_empty(), "the adapter runs again");
        });
    }

    #[test]
    fn a_recorded_pause_that_never_happened_does_not_block_later_backups() {
        with_host("never", |host, runtime| {
            record_hold(host.controller_dir, "zigbee2mqtt").unwrap();

            recover_interrupted_backup(host).expect("recover");
            copy_zigbee(host).expect("the next backup");

            assert!(runtime.paused().is_empty());
        });
    }

    #[test]
    fn an_adapter_that_can_be_neither_paused_nor_stopped_fails_the_backup_once() {
        with_host("neither", |host, runtime| {
            runtime.fail_next("pause zigbee2mqtt");
            runtime.fail_next("stop zigbee2mqtt");

            assert!(copy_zigbee(host).is_err());
            copy_zigbee(host).expect("the next backup");

            assert!(runtime.paused().is_empty());
            assert!(runtime.stopped().is_empty());
        });
    }
}
