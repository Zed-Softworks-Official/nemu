//! Home backups through the host Archiver (ADR-0049). [`ArchiverControl`] is
//! how the domain reaches it; `nemu` (core) implements it over the
//! Archiver's Unix socket, and tests fake it.
//!
//! The Backup key (ADR-0050) comes from `backup_key`: a backup takes its
//! public half, generation and Recovery Key wrap, which the archive header
//! records; a restore takes its private half for that one job.

use std::io::Read;
use std::sync::Arc;
use std::sync::PoisonError;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tokio::sync::watch;

use crate::backup_key::BackupKeyHeader;
use crate::devices::Protocol;
use crate::state::Home;

pub use nemu_backup_format::keys::wipe;
pub use nemu_backup_format::{BackupPrivateKey, BackupPublicKey};

/// Where the encrypted archive goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupDestination {
    /// Back to Core, through [`BackupEvents::data`], for a local backup.
    Stream,
    /// Uploaded by the Archiver, for a Cloud backup.
    Upload { url: String },
}

/// The archive a restore reads, streamed from Core: a file an Owner sends
/// over a Local link, or a Cloud backup Core downloads.
pub type RestoreArchive = Box<dyn Read + Send>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSummary {
    pub bytes: u64,
    /// Unix seconds.
    pub created_at: u64,
    pub key_generation: u32,
    pub platform_version: String,
    /// For an upload: where it went, which Core records the Cloud backup
    /// by.
    pub upload: Option<StoredUpload>,
}

/// An uploaded archive, as Convex storage knows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpload {
    /// Where the upload URL stored it (Convex's `storageId`).
    pub storage_id: String,
    /// The SHA-256 of what was uploaded, base64. Only the Home that
    /// uploaded knows it, so naming it ties the storage ID to this Home
    /// (NEM-486).
    pub sha256: String,
}

/// The last restore the Archiver ran, which Core reads after it restarts:
/// a restore stops Core, so it never hears how the restore ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RestoreOutcome {
    #[serde(rename_all = "camelCase")]
    Running { started_at: u64 },
    #[serde(rename_all = "camelCase")]
    Restored {
        started_at: u64,
        finished_at: u64,
        /// The Release the backup was taken on.
        platform_version: String,
        migrated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        started_at: u64,
        finished_at: u64,
        /// An [`ArchiverError::code`].
        code: String,
        message: String,
        /// The newer Release to install first, for `backup_newer_release`.
        #[serde(skip_serializing_if = "Option::is_none")]
        platform_version: Option<String>,
    },
}

/// The last restore, and what the Home it replaced handed over: the bytes
/// Core passed as the restore's carry-over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastRestore {
    pub outcome: RestoreOutcome,
    pub carry_over: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreSummary {
    /// The Release the backup was taken on.
    pub platform_version: String,
    /// The backup came from an older Release and was migrated forward.
    pub migrated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArchiverError {
    /// An Update holds the host; a scheduled backup is skipped.
    #[error("skipped: Update running")]
    UpdateRunning,
    #[error("another backup or restore is running")]
    Busy,
    #[error("the Home is in Maintenance mode")]
    InMaintenance,
    #[error("the backup is larger than 4 GiB")]
    TooLarge,
    #[error("the installed Release is not known")]
    ReleaseUnknown,
    /// The backup is from a newer Release, which must be installed first.
    #[error("the backup is from Release {platform_version}, newer than this Home's")]
    NewerRelease { platform_version: String },
    #[error("the Backup key does not open this backup")]
    WrongKey,
    #[error("not a Home backup")]
    NotAnArchive,
    #[error("this Home backup format is not supported")]
    UnsupportedFormat,
    #[error("the backup is damaged")]
    Damaged,
    /// The restore failed and the previous Home is running again.
    #[error("{0}")]
    RolledBack(String),
    /// The previous Home could not be brought back yet.
    #[error("{0}")]
    RollbackFailed(String),
    #[error("{0}")]
    Failed(String),
    /// The Archiver did not answer.
    #[error("{0}")]
    Unavailable(String),
}

impl ArchiverError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::UpdateRunning => "update_running",
            Self::Busy => "backup_busy",
            Self::InMaintenance => "maintenance",
            Self::TooLarge => "backup_too_large",
            Self::ReleaseUnknown => "release_unknown",
            Self::NewerRelease { .. } => "backup_newer_release",
            Self::WrongKey => "backup_wrong_key",
            Self::NotAnArchive => "not_a_backup",
            Self::UnsupportedFormat => "backup_format_unsupported",
            Self::Damaged => "backup_damaged",
            Self::RolledBack(_) => "restore_rolled_back",
            Self::RollbackFailed(_) => "restore_rollback_failed",
            Self::Failed(_) => "backup_failed",
            Self::Unavailable(_) => "archiver_unavailable",
        }
    }
}

/// What the Archiver tells Core while a backup runs.
pub trait BackupEvents: Send {
    fn block_device_management(&mut self);
    fn pausing_adapter(&mut self, adapter: Protocol);
    fn resumed_adapter(&mut self, adapter: Protocol);
    /// A piece of the encrypted archive, for [`BackupDestination::Stream`].
    fn data(&mut self, bytes: &[u8]) -> Result<(), String>;
    /// Signs the finished archive's digest with the Controller's identity
    /// key (S5): only this Controller can make an archive it will restore
    /// with its own Backup key.
    fn sign_archive(&mut self, digest: &[u8; 32]) -> [u8; 64];
}

/// What the Archiver tells Core while a restore runs.
pub trait RestoreEvents: Send {
    /// The header, the Release and the key passed, and the Archiver holds
    /// the whole archive. It stops Core next.
    fn accepted(&mut self);
}

/// The host Archiver. Calls block; the domain runs them off the runtime.
pub trait ArchiverControl: Send + Sync {
    /// `key` is the Backup key generation to encrypt to, as the header
    /// records it.
    fn backup(
        &self,
        key: &BackupKeyHeader,
        destination: &BackupDestination,
        events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError>;

    /// `carry_over` is kept with the outcome for the restored Core to read.
    fn restore(
        &self,
        key: BackupPrivateKey,
        archive: RestoreArchive,
        carry_over: &[u8],
        events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError>;

    /// The last restore, or `None` if it never ran one.
    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError>;

    /// Whether the Archiver answers at all, for its System status.
    fn answers(&self) -> bool;
}

pub const ARCHIVER_UNAVAILABLE: &str = "the Archiver is not available";

/// No Archiver on this host.
#[derive(Debug, Default)]
pub struct MissingArchiver;

impl ArchiverControl for MissingArchiver {
    fn backup(
        &self,
        _key: &BackupKeyHeader,
        _destination: &BackupDestination,
        _events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError> {
        Err(ArchiverError::Unavailable(ARCHIVER_UNAVAILABLE.to_string()))
    }

    fn restore(
        &self,
        _key: BackupPrivateKey,
        _archive: RestoreArchive,
        _carry_over: &[u8],
        _events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError> {
        Err(ArchiverError::Unavailable(ARCHIVER_UNAVAILABLE.to_string()))
    }

    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError> {
        Err(ArchiverError::Unavailable(ARCHIVER_UNAVAILABLE.to_string()))
    }

    fn answers(&self) -> bool {
        false
    }
}

/// Where [`take_backup`] sends the archive's pieces.
pub type BackupSink = Box<dyn FnMut(&[u8]) -> Result<(), String> + Send>;

/// Takes a Home backup while the Home runs. Device management is refused
/// and Commands to a paused adapter wait until the Archiver says otherwise,
/// and both end with the backup, however it ends. `sink` receives a
/// streamed archive.
pub async fn take_backup(
    home: &Home,
    key: BackupKeyHeader,
    destination: BackupDestination,
    sink: BackupSink,
) -> Result<BackupSummary, ArchiverError> {
    let activity = Arc::clone(&home.backup_activity);
    if !activity.begin() {
        return Err(ArchiverError::Busy);
    }
    let archiver = Arc::clone(&home.archiver);
    let held = Arc::clone(&activity);
    let identity = home.identity.keypair.signing_key.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut events = HomeBackupEvents {
            activity: held,
            sink,
            identity,
        };
        archiver.backup(&key, &destination, &mut events)
    })
    .await;
    activity.end();
    result.unwrap_or_else(|error| Err(ArchiverError::Failed(error.to_string())))
}

/// Starts restoring a Home backup, and returns once the Archiver has
/// accepted it (or, if it never says so, finished it). The Archiver then
/// stops Core to replace its stores, so a restore that goes on ends with
/// this Core replaced; its outcome is [`ArchiverControl::last_restore`].
pub async fn restore_backup(
    home: &Home,
    key: BackupPrivateKey,
    archive: RestoreArchive,
    carry_over: Vec<u8>,
) -> Result<(), ArchiverError> {
    let archiver = Arc::clone(&home.archiver);
    let (accepted, on_accepted) = tokio::sync::oneshot::channel();
    let job = tokio::task::spawn_blocking(move || {
        let mut events = AcceptedEvent(Some(accepted));
        archiver.restore(key, archive, &carry_over, &mut events)
    });
    tokio::pin!(job);
    tokio::select! {
        biased;
        Ok(()) = on_accepted => Ok(()),
        finished = &mut job => finished
            .unwrap_or_else(|error| Err(ArchiverError::Failed(error.to_string())))
            .map(|_| ()),
    }
}

struct AcceptedEvent(Option<tokio::sync::oneshot::Sender<()>>);

impl RestoreEvents for AcceptedEvent {
    fn accepted(&mut self) {
        if let Some(accepted) = self.0.take() {
            let _ = accepted.send(());
        }
    }
}

/// The last restore. `None` when there was none.
pub async fn last_restore(home: &Home) -> Result<Option<LastRestore>, ArchiverError> {
    last_restore_from(&home.archiver).await
}

/// The longest a System status read waits for the Archiver's ping, even
/// when its socket never lets the connection through.
const ANSWER_DEADLINE: std::time::Duration = std::time::Duration::from_secs(3);

/// The ping that is out, if any. A reader that arrives while one is out
/// waits for its answer instead of starting another.
static IN_FLIGHT: std::sync::Mutex<Option<watch::Receiver<Option<bool>>>> =
    std::sync::Mutex::new(None);
/// Set while a ping's blocking job runs. A ping stuck past its deadline
/// keeps its thread, so no other starts until it returns.
static PING_OUT: AtomicBool = AtomicBool::new(false);

/// Clears [`PING_OUT`] however the ping ends, a panic included.
struct PingOut;

impl Drop for PingOut {
    fn drop(&mut self) {
        PING_OUT.store(false, Ordering::Release);
    }
}

/// Whether the Archiver answers its ping, asked off the runtime. Readers
/// that overlap share one ping, so each waits at most its deadline. While
/// an earlier ping is still stuck, it doesn't answer.
pub async fn answers(archiver: &Arc<dyn ArchiverControl>) -> bool {
    let mut answer = {
        let mut in_flight = IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner);
        match in_flight.as_ref() {
            // A ping whose task ended without answering (runtime shutdown)
            // is replaced.
            Some(answer) if answer.has_changed().is_ok() => answer.clone(),
            _ => {
                let (send, answer) = watch::channel(None);
                *in_flight = Some(answer.clone());
                // Spawned, so a reader that goes away doesn't end the ping.
                tokio::spawn(ping(Arc::clone(archiver), send));
                answer
            }
        }
    };
    matches!(
        answer
            .wait_for(Option::is_some)
            .await
            .map(|answered| *answered),
        Ok(Some(true))
    )
}

async fn ping(archiver: Arc<dyn ArchiverControl>, send: watch::Sender<Option<bool>>) {
    let answered = if PING_OUT.swap(true, Ordering::AcqRel) {
        false
    } else {
        let out = PingOut;
        let ping = tokio::task::spawn_blocking(move || {
            let _out = out;
            archiver.answers()
        });
        matches!(
            tokio::time::timeout(ANSWER_DEADLINE, ping).await,
            Ok(Ok(true))
        )
    };
    // Readers from now on start a fresh ping.
    *IN_FLIGHT.lock().unwrap_or_else(PoisonError::into_inner) = None;
    let _ = send.send(Some(answered));
}

/// [`last_restore`], from `archiver`.
pub async fn last_restore_from(
    archiver: &Arc<dyn ArchiverControl>,
) -> Result<Option<LastRestore>, ArchiverError> {
    let archiver = Arc::clone(archiver);
    tokio::task::spawn_blocking(move || archiver.last_restore())
        .await
        .unwrap_or_else(|error| Err(ArchiverError::Failed(error.to_string())))
}

struct HomeBackupEvents {
    activity: Arc<crate::backup_activity::BackupActivity>,
    sink: BackupSink,
    identity: ed25519_dalek::SigningKey,
}

impl BackupEvents for HomeBackupEvents {
    fn block_device_management(&mut self) {
        self.activity.block_device_management();
    }

    fn pausing_adapter(&mut self, adapter: Protocol) {
        self.activity.pause(adapter);
    }

    fn resumed_adapter(&mut self, adapter: Protocol) {
        self.activity.resume(adapter);
    }

    fn data(&mut self, bytes: &[u8]) -> Result<(), String> {
        (self.sink)(bytes)
    }

    fn sign_archive(&mut self, digest: &[u8; 32]) -> [u8; 64] {
        use ed25519_dalek::Signer;
        self.identity
            .sign(&nemu_backup_format::signed_message(digest))
            .to_bytes()
    }
}

#[cfg(test)]
mod answer_tests {
    use std::sync::{Arc, Mutex, mpsc};

    use super::*;

    /// An Archiver whose ping answers `true` only once released, as when
    /// it is slow, or never, as when its socket stops accepting.
    struct GatedArchiver(Mutex<mpsc::Receiver<()>>);

    impl ArchiverControl for GatedArchiver {
        fn backup(
            &self,
            _: &BackupKeyHeader,
            _: &BackupDestination,
            _: &mut dyn BackupEvents,
        ) -> Result<BackupSummary, ArchiverError> {
            unreachable!()
        }
        fn restore(
            &self,
            _: BackupPrivateKey,
            _: RestoreArchive,
            _: &[u8],
            _: &mut dyn RestoreEvents,
        ) -> Result<RestoreSummary, ArchiverError> {
            unreachable!()
        }
        fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError> {
            unreachable!()
        }
        fn answers(&self) -> bool {
            self.0.lock().unwrap().recv().is_ok()
        }
    }

    fn gated() -> (mpsc::Sender<()>, Arc<dyn ArchiverControl>) {
        let (release, gate) = mpsc::channel();
        (release, Arc::new(GatedArchiver(Mutex::new(gate))))
    }

    /// The statics are shared, so the cases run in order.
    #[tokio::test]
    async fn overlapping_readers_share_one_ping_and_a_stuck_one_is_not_repeated() {
        // The first ping since start, slow but healthy: a reader that
        // overlaps it gets its answer, up, and starts no second ping.
        let (release, archiver) = gated();
        let first = tokio::spawn({
            let archiver = Arc::clone(&archiver);
            async move { answers(&archiver).await }
        });
        while !PING_OUT.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
        let second = tokio::spawn({
            let archiver = Arc::clone(&archiver);
            async move { answers(&archiver).await }
        });
        tokio::task::yield_now().await;
        release.send(()).unwrap();
        assert!(first.await.unwrap(), "the first reader");
        assert!(second.await.unwrap(), "the overlapping reader");

        // A ping that never returns: down after its deadline, and a later
        // reader starts no second ping while it is stuck.
        let (release, archiver) = gated();
        assert!(!answers(&archiver).await);
        let stuck = Arc::strong_count(&archiver);
        assert!(!answers(&archiver).await, "still stuck");
        assert_eq!(Arc::strong_count(&archiver), stuck, "no second ping");
        release.send(()).unwrap();
    }
}
