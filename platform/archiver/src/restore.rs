//! Restoring a Home backup in Maintenance mode (ADR-0049).

use std::cmp::Ordering;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::{Deserialize, Serialize};
use updater::{HealthView, HostJob, HostLock, HostLockError};

use crate::archive::{ArchiveError, ArchiveReader, read_header};
use crate::backup::DATABASE_ENTRY;
use crate::host::Host;
use crate::keys::BackupPrivateKey;
use crate::payload::{EntryKind, PayloadReader};
use crate::stores::{self, RESTORE_STOPS, STORES};

#[derive(Debug)]
pub struct RestoreRequest {
    /// The private Backup key, for this one restore.
    pub key: BackupPrivateKey,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreSummary {
    /// The Release the backup was taken on.
    pub platform_version: String,
    /// True when the backup came from an older Release and was migrated.
    pub migrated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RestoreError {
    #[error("an Update, backup or restore is running")]
    Busy,
    /// The backup is from a newer Release, which must be installed first.
    #[error("the backup is from Release {platform_version}, newer than this Home's")]
    NewerRelease { platform_version: String },
    #[error("the installed Release is not known")]
    ReleaseUnknown,
    #[error(transparent)]
    Archive(#[from] ArchiveError),
    /// The restore failed and the previous Home is back.
    #[error("the restore failed and the previous Home was brought back: {0}")]
    RolledBack(String),
    /// The previous Home could not be brought back; Maintenance mode stays
    /// and the Archiver retries when it next starts.
    #[error("the restore failed and the previous Home could not be brought back: {0}")]
    RollbackFailed(String),
}

/// A whole archive, kept where it can be read twice: once to authenticate
/// it, then to restore it.
pub trait StagedArchive: Read + Seek {}

impl<T: Read + Seek> StagedArchive for T {}

/// Replaces the Home with the backup staged in `input`, in Maintenance
/// mode. The header, the Release, the key and every chunk are checked
/// before anything stops. Any failure after that brings the previous Home
/// back.
pub fn restore(
    host: &Host<'_>,
    request: RestoreRequest,
    input: &mut dyn StagedArchive,
) -> Result<RestoreSummary, RestoreError> {
    restore_with(host, request, input, &mut || {})
}

/// [`restore`], calling `accepted` once the header, the Release, the key
/// and every chunk have passed and just before the Home stops: the last
/// moment Core can still tell its Owner, because the restore stops Core.
pub fn restore_with(
    host: &Host<'_>,
    request: RestoreRequest,
    input: &mut dyn StagedArchive,
    accepted: &mut dyn FnMut(),
) -> Result<RestoreSummary, RestoreError> {
    let _lock =
        HostLock::try_acquire(host.controller_dir, HostJob::Restore).map_err(
            |error| match error {
                HostLockError::Busy(_) => RestoreError::Busy,
                HostLockError::Unavailable(message) => RestoreError::RollbackFailed(message),
            },
        )?;
    recover_interrupted_restore(host).map_err(RestoreError::RollbackFailed)?;
    if updater::maintenance_mode(host.controller_dir) {
        return Err(RestoreError::Busy);
    }
    let (header, header_bytes) = read_header(input)?;
    let migrated = check_release(host.controller_dir, &header.release.platform_version)?;
    let payload = input.stream_position().map_err(io_error)?;
    ArchiveReader::open(&mut *input, &header, &header_bytes, &request.key)?.finish()?;
    input.seek(SeekFrom::Start(payload)).map_err(io_error)?;
    let reader = ArchiveReader::open(input, &header, &header_bytes, &request.key)?;
    drop(request);
    accepted();

    let before = host.health.before_install();
    updater::set_maintenance_flag(host.controller_dir, true)
        .map_err(RestoreError::RollbackFailed)?;
    match replace(host, reader, before) {
        Ok(()) => {
            finish(host).map_err(RestoreError::RollbackFailed)?;
            Ok(RestoreSummary {
                platform_version: header.release.platform_version,
                migrated,
            })
        }
        Err(error) => match roll_back(host) {
            Ok(()) => Err(RestoreError::RolledBack(error)),
            Err(rollback) => Err(RestoreError::RollbackFailed(format!(
                "{error}; then {rollback}"
            ))),
        },
    }
}

/// Finishes a restore the Archiver stopped in the middle of: completes one
/// that had passed its health gate, and otherwise brings the previous Home
/// back. Does nothing when no restore was under way.
pub fn recover_interrupted_restore(host: &Host<'_>) -> Result<(), String> {
    match read_journal(host.controller_dir)? {
        None => Ok(()),
        Some(journal) if journal.committed => finish(host),
        Some(journal) if journal.brought_back => restart_previous(host),
        Some(_) => roll_back(host),
    }
}

/// `true` when the backup is from an older Release and will be migrated.
fn check_release(controller_dir: &Path, backup: &str) -> Result<bool, RestoreError> {
    let installed = updater::installed_release(controller_dir)
        .ok()
        .flatten()
        .and_then(|stored| stored.platform_version)
        .ok_or(RestoreError::ReleaseUnknown)?;
    match updater::compare_platform_versions(backup, &installed) {
        Some(Ordering::Greater) => Err(RestoreError::NewerRelease {
            platform_version: backup.to_string(),
        }),
        Some(ordering) => Ok(ordering == Ordering::Less),
        None => Err(RestoreError::ReleaseUnknown),
    }
}

fn replace<R: Read>(
    host: &Host<'_>,
    reader: ArchiveReader<R>,
    before: HealthView,
) -> Result<(), String> {
    let dir = host.controller_dir;
    let mut journal = Journal::default();
    write_journal(dir, &journal)?;
    host.runtime.stop(RESTORE_STOPS)?;
    for store in STORES {
        stores::set_aside(dir, store).map_err(|error| error.to_string())?;
        journal.stores.push(store.name.to_string());
        write_journal(dir, &journal)?;
    }
    host.database.set_aside()?;

    let mut payload = PayloadReader::new(reader);
    let mut loaded = false;
    while let Some((path, kind)) = payload.next().map_err(describe)? {
        if kind == EntryKind::Dump {
            if loaded || path != DATABASE_ENTRY {
                return Err("the backup holds an unexpected database".to_string());
            }
            host.database.load(&mut payload.data())?;
            loaded = true;
        } else {
            stores::write_entry(&mut payload, dir, &path, &kind).map_err(describe)?;
        }
    }
    if !loaded {
        return Err("the backup holds no database".to_string());
    }
    payload
        .into_inner()
        .finish()
        .map_err(|error| error.to_string())?;
    host.database.migrate()?;

    host.runtime.start(RESTART_ORDER)?;
    health_gate(host, before)?;
    journal.committed = true;
    write_journal(dir, &journal)
}

/// Keeps the restored Home: drops what was set aside, leaves Maintenance mode.
fn finish(host: &Host<'_>) -> Result<(), String> {
    host.database.discard_set_aside()?;
    stores::discard_set_aside(host.controller_dir).map_err(|error| error.to_string())?;
    remove_journal(host.controller_dir)?;
    updater::set_maintenance_flag(host.controller_dir, false)
}

/// Brings back every store a restore set aside, and the database, then
/// starts the previous Home and leaves Maintenance mode.
fn roll_back(host: &Host<'_>) -> Result<(), String> {
    let dir = host.controller_dir;
    let journal = read_journal(dir)?.unwrap_or_default();
    let _ = host.runtime.stop(RESTORE_STOPS);
    for name in &journal.stores {
        if let Some(store) = stores::store_named(name) {
            stores::bring_back(dir, store).map_err(|error| error.to_string())?;
        }
    }
    // A store moved aside just before the Archiver stopped, and not yet
    // journalled, comes back too.
    for store in STORES {
        if !journal.stores.iter().any(|name| name == store.name) {
            stores::bring_back_if_set_aside(dir, store).map_err(|error| error.to_string())?;
        }
    }
    host.database.bring_back()?;
    write_journal(
        dir,
        &Journal {
            brought_back: true,
            ..journal
        },
    )?;
    stores::discard_set_aside(dir).map_err(|error| error.to_string())?;
    restart_previous(host)
}

/// Starts the Home a rollback brought back and leaves Maintenance mode.
fn restart_previous(host: &Host<'_>) -> Result<(), String> {
    host.runtime.start(RESTART_ORDER)?;
    updater::set_maintenance_flag(host.controller_dir, false)?;
    remove_journal(host.controller_dir)
}

/// Services in the order a Home starts them.
const RESTART_ORDER: &[&str] = &["mosquitto", "zigbee2mqtt", "nemu-matter", "nemu-core"];
const HEALTH_GATE_SECS: u64 = 60;
const HEALTH_GATE_LIMIT_SECS: u64 = 600;

/// Core, and each adapter that was online before, must stay healthy for a
/// minute, within ten.
fn health_gate(host: &Host<'_>, before: HealthView) -> Result<(), String> {
    let zigbee = before.answered && before.zigbee_online;
    let matter = before.answered && before.matter_online;
    let started = host.clock.now();
    let mut healthy_since = None;
    loop {
        let now = host.clock.now();
        if now.saturating_sub(started) > HEALTH_GATE_LIMIT_SECS {
            return Err("the restored Home did not pass its health gate".to_string());
        }
        let sample = host.health.during_gate(now);
        let healthy = sample.core_healthy()
            && (!zigbee || sample.zigbee_online)
            && (!matter || sample.matter_online);
        if healthy {
            let since = *healthy_since.get_or_insert(now);
            if now.saturating_sub(since) >= HEALTH_GATE_SECS {
                return Ok(());
            }
        } else {
            healthy_since = None;
        }
        let next = now.saturating_add(1);
        if !host.clock.wait_until(next) || host.clock.now() <= now {
            return Err("the restored Home did not pass its health gate".to_string());
        }
    }
}

/// What a restore has set aside, so a restart can finish or undo it.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    /// Stores moved aside (or found absent) so far.
    stores: Vec<String>,
    /// The restored Home passed its gate; only cleanup is left.
    committed: bool,
    /// The previous Home's stores are back; it only needs starting.
    #[serde(default)]
    brought_back: bool,
}

const JOURNAL: &str = "archiver/restore-journal.json";

fn read_journal(dir: &Path) -> Result<Option<Journal>, String> {
    match std::fs::read(dir.join(JOURNAL)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| format!("the restore journal is unreadable: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn write_journal(dir: &Path, journal: &Journal) -> Result<(), String> {
    let path = dir.join(JOURNAL);
    let staged = path.with_extension("next");
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(path.parent().expect("journal has a parent"))?;
        let bytes = serde_json::to_vec(journal).map_err(std::io::Error::other)?;
        let mut file = std::fs::File::create(&staged)?;
        std::io::Write::write_all(&mut file, &bytes)?;
        file.sync_all()?;
        std::fs::rename(&staged, &path)
    };
    write().map_err(|error| format!("could not write the restore journal: {error}"))
}

fn remove_journal(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(dir.join(JOURNAL)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn io_error(error: std::io::Error) -> RestoreError {
    RestoreError::Archive(ArchiveError::from_io(&error))
}

fn describe(error: std::io::Error) -> String {
    ArchiveError::from_io(&error).to_string()
}
