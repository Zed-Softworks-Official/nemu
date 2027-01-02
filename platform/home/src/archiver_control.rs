use std::io::Read;
use std::sync::Arc;

use serde::Serialize;

use crate::backup_key::BackupKeyHeader;
use crate::devices::Protocol;
use crate::shared_ping::SharedPing;
use crate::state::Home;

pub use nemu_backup_format::keys::wipe;
pub use nemu_backup_format::{BackupPrivateKey, BackupPublicKey};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupDestination {
    Stream,
    Upload { url: String, max_bytes: Option<u64> },
}

pub type RestoreArchive = Box<dyn Read + Send>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSummary {
    pub bytes: u64,
    pub created_at: u64,
    pub key_generation: u32,
    pub platform_version: String,
    pub upload: Option<StoredUpload>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpload {
    pub storage_id: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RestoreOutcome {
    #[serde(rename_all = "camelCase")]
    Running { started_at: u64 },
    #[serde(rename_all = "camelCase")]
    Restored {
        started_at: u64,
        finished_at: u64,
        platform_version: String,
        migrated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        started_at: u64,
        finished_at: u64,
        code: String,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        platform_version: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastRestore {
    pub outcome: RestoreOutcome,
    pub carry_over: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreSummary {
    pub platform_version: String,
    pub migrated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArchiverError {
    #[error("skipped: Update running")]
    UpdateRunning,
    #[error("skipped: OS update running")]
    OsUpdateRunning,
    #[error("another backup, restore or Service restart is running")]
    Busy,
    #[error("the Home is in Maintenance mode")]
    InMaintenance,
    #[error("the backup is larger than 4 GiB")]
    TooLarge,
    #[error("the installed Release is not known")]
    ReleaseUnknown,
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
    #[error("{0}")]
    RolledBack(String),
    #[error("{0}")]
    RollbackFailed(String),
    #[error("{0}")]
    Failed(String),
    #[error("{0}")]
    Unavailable(String),
}

impl ArchiverError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::UpdateRunning => "update_running",
            Self::OsUpdateRunning => "os_update_running",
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

pub trait BackupEvents: Send {
    fn block_device_management(&mut self);
    fn pausing_adapter(&mut self, adapter: Protocol);
    fn resumed_adapter(&mut self, adapter: Protocol);
    fn data(&mut self, bytes: &[u8]) -> Result<(), String>;
    fn sign_archive(&mut self, digest: &[u8; 32]) -> [u8; 64];
}

pub trait RestoreEvents: Send {
    fn accepted(&mut self);
}

pub trait ArchiverControl: Send + Sync {
    fn backup(
        &self,
        key: &BackupKeyHeader,
        destination: &BackupDestination,
        events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError>;

    fn restore(
        &self,
        key: BackupPrivateKey,
        archive: RestoreArchive,
        carry_over: &[u8],
        events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError>;

    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError>;

    fn answers(&self) -> bool;
}

pub const ARCHIVER_UNAVAILABLE: &str = "the Archiver is not available";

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

pub type BackupSink = Box<dyn FnMut(&[u8]) -> Result<(), String> + Send>;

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

pub async fn last_restore(home: &Home) -> Result<Option<LastRestore>, ArchiverError> {
    last_restore_from(&home.archiver).await
}

static PING: SharedPing = SharedPing::new();

pub async fn answers(archiver: &Arc<dyn ArchiverControl>) -> bool {
    let archiver = Arc::clone(archiver);
    PING.ask(move || archiver.answers()).await
}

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

    #[tokio::test]
    async fn overlapping_readers_share_one_ping_and_a_stuck_one_is_not_repeated() {
        let (release, archiver) = gated();
        let first = tokio::spawn({
            let archiver = Arc::clone(&archiver);
            async move { answers(&archiver).await }
        });
        while !PING.is_out() {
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

        let (release, archiver) = gated();
        assert!(!answers(&archiver).await);
        let stuck = Arc::strong_count(&archiver);
        assert!(!answers(&archiver).await, "still stuck");
        assert_eq!(Arc::strong_count(&archiver), stuck, "no second ping");
        release.send(()).unwrap();
    }
}
