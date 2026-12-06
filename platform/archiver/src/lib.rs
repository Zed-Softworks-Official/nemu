//! The Archiver (ADR-0049): the host daemon that takes, encrypts and restores
//! Home backups while the Home keeps running.

pub use nemu_backup_format::{archive, keys};
mod backup;
pub mod daemon;
mod database;
mod host;
mod payload;
mod priority;
mod restore;
mod stores;

pub use archive::{ArchiveError, ArchiveHeader, ArchiveRelease, read_header};
pub use backup::{
    BackupError, BackupRequest, BackupSummary, SIZE_CAP, backup, recover_interrupted_backup,
};
pub use database::{Database, Postgres};
pub use host::{CoreLink, Host};
pub use keys::{BackupPrivateKey, BackupPublicKey};
pub use restore::{
    RestoreError, RestoreRequest, RestoreSummary, StagedArchive, recover_interrupted_restore,
    restore, restore_with,
};
pub use stores::{Adapter, RESTORE_STOPS, STORES, Store};

#[cfg(test)]
mod job_tests;
