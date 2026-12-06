//! Owner-facing local Home backups and restores (ADR-0013, ADR-0049,
//! ADR-0050, NEM-146), through the host Archiver.
//!
//! An archive can be gigabytes and a Local link message is at most 32 MiB,
//! so files move in pieces, each piece one request:
//!
//! - **Saving** ([`save_local_backup`], then [`read_local_backup`] until
//!   `done`): Core takes a backup streamed back from the Archiver and hands
//!   it out as the Owner's Access Client asks for each piece by offset. A
//!   retried read of the last piece gets that piece again. The last piece
//!   records the backup ([`LocalBackupRecord`]); the file is never kept on
//!   the Controller.
//! - **Restoring** ([`begin_restore`] or, on an unclaimed Controller,
//!   [`begin_home_restore`], then [`upload_restore_piece`] until `last`):
//!   once the header has arrived Core picks the key by the restore-key rule
//!   (`backup_key::restore_key`) and streams the archive to the Archiver.
//!   The last piece is answered once the Archiver accepts the archive. The
//!   Archiver then stops Core, so the client reads the outcome after Core
//!   comes back ([`restore_outcome`], [`home_restore_outcome`]).
//!
//! A restore brings back the Home as the backup had it, including its
//! Access Client tombstones. So that it never brings back an Access Client
//! revoked since, Core hands the current tombstones to the Archiver with
//! the restore, and the restored Core applies them when it starts
//! ([`keep_after_restore`]).
//!
//! Saving and restoring are Owner-only and Local-link-only; the transports
//! enforce the Local link. Neither file nor key goes through Convex.

use std::io::Read;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::{DateTime, TimeZone, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use crate::archiver_control::{
    ArchiverControl, ArchiverError, BackupDestination, BackupSummary, LastRestore, RestoreOutcome,
    last_restore, last_restore_from, restore_backup, take_backup,
};
use crate::backup_key::{self, BackupKeyHeader, SuppliedBackupKey};
use crate::caller::AuthenticatedClient;
use crate::db::schema::local_backups;
use crate::db_conn::query;
use crate::error::{Error, Result};
use crate::members::require_owner;
use crate::relay_crypto::wire::{b64url_decode, b64url_decode_32, b64url_encode};
use crate::state::Home;

/// The most a piece carries either way, before base64url. Well under a
/// Local link message.
pub const PIECE_BYTES: usize = 4 * 1024 * 1024;
/// A save or restore nobody touches for this long is abandoned, and the
/// Archiver's job with it.
const IDLE_LIMIT: Duration = Duration::from_secs(120);
/// What the Archiver may stream ahead of the Owner's reads, in its pieces.
const STREAM_AHEAD: usize = 256;
/// The most a restore may send: a backup stops at 4 GiB, and its signature
/// follows. The Archiver refuses more too.
const RESTORE_CAP: u64 = 4 * 1024 * 1024 * 1024 + 4096;

/// The save and the restore in progress. Memory only: a restart forgets
/// them, and the Archiver's job ends with the connection.
pub struct HomeBackups {
    download: Mutex<Option<Download>>,
    upload: Mutex<Option<Upload>>,
    idle_limit: Duration,
    restore_cap: u64,
}

impl Default for HomeBackups {
    fn default() -> Self {
        Self::idle_after(IDLE_LIMIT)
    }
}

impl HomeBackups {
    fn idle_after(idle_limit: Duration) -> Self {
        Self {
            download: Mutex::default(),
            upload: Mutex::default(),
            idle_limit,
            restore_cap: RESTORE_CAP,
        }
    }

    /// Refuses a restore past `cap` bytes, for tests that can't send 4 GiB.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_restore_cap(mut self, cap: u64) -> Self {
        self.restore_cap = cap;
        self
    }

    /// Abandons a save or restore nobody touches for `idle_limit`, for tests
    /// that can't wait the two minutes.
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_idle_limit(idle_limit: Duration) -> Self {
        Self::idle_after(idle_limit)
    }

    /// How often a watcher looks for an abandoned save or restore.
    fn idle_check(&self) -> Duration {
        self.idle_limit / 8
    }
}

/// A local backup an Owner saved as a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupRecord {
    pub id: Uuid,
    pub created_at: DateTime<Utc>,
    pub saved_by: SavedBy,
    pub bytes: u64,
    pub platform_version: String,
    pub key_generation: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedBy {
    pub user_id: Option<String>,
    pub email: String,
}

/// `listBackups`: the records of local backups, newest first, and the
/// current Backup key generation, so a client can say which files open
/// only with an older key.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupList {
    pub key_generation: Option<u32>,
    pub local_backups: Vec<LocalBackupRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupStarted {
    pub download_id: Uuid,
}

/// One piece of a local backup. The last has `done` and the record.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupPiece {
    pub download_id: Uuid,
    pub offset: u64,
    /// Base64url.
    pub data: String,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<LocalBackupRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreUpload {
    pub upload_id: Uuid,
    /// The most one piece may carry.
    pub piece_bytes: usize,
}

/// What a restore piece did.
#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RestoreProgress {
    /// Core has the archive up to `received` bytes.
    Received { received: u64 },
    /// The Archiver accepted the archive and is replacing the Home. Core
    /// stops next; read the outcome after it comes back.
    Started,
}

/// A key a restore request carries.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreKey {
    /// The Backup private key from an Owner's Access Client, base64url.
    #[serde(default)]
    pub backup_key: Option<String>,
    /// The Recovery Key as the Owner typed it.
    #[serde(default)]
    pub recovery_key: Option<String>,
}

impl RestoreKey {
    /// The key this request carries, if any.
    pub fn into_supplied(self) -> Result<Option<SuppliedBackupKey>> {
        self.supplied()
    }

    fn supplied(self) -> Result<Option<SuppliedBackupKey>> {
        match (self.backup_key, self.recovery_key) {
            (None, None) => Ok(None),
            (Some(key), None) => b64url_decode_32(&key)
                .map(|key| Some(SuppliedBackupKey::FromAccessClient(key)))
                .ok_or_else(|| {
                    Error::bad_request("invalid_backup_key", "That isn't a Backup key.")
                }),
            (None, Some(typed)) => Ok(Some(SuppliedBackupKey::RecoveryKey(typed))),
            (Some(_), Some(_)) => Err(Error::bad_request(
                "invalid_restore_key",
                "Send a Backup key or the Recovery Key, not both.",
            )),
        }
    }
}

// ---- Records ----

#[derive(Queryable)]
struct RecordRow {
    id: Uuid,
    created_at: DateTime<Utc>,
    saved_by_user_id: Option<String>,
    saved_by_email: String,
    bytes: i64,
    platform_version: String,
    key_generation: i32,
}

impl From<RecordRow> for LocalBackupRecord {
    fn from(row: RecordRow) -> Self {
        Self {
            id: row.id,
            created_at: row.created_at,
            saved_by: SavedBy {
                user_id: row.saved_by_user_id,
                email: row.saved_by_email,
            },
            bytes: u64::try_from(row.bytes).unwrap_or(0),
            platform_version: row.platform_version,
            key_generation: u32::try_from(row.key_generation).unwrap_or(0),
        }
    }
}

async fn insert_record(home: &Home, record: LocalBackupRecord) -> Result<()> {
    query(home, move |conn| {
        diesel::insert_into(local_backups::table)
            .values((
                local_backups::id.eq(record.id),
                local_backups::created_at.eq(record.created_at),
                local_backups::saved_by_user_id.eq(record.saved_by.user_id),
                local_backups::saved_by_email.eq(record.saved_by.email),
                local_backups::bytes.eq(i64::try_from(record.bytes).unwrap_or(i64::MAX)),
                local_backups::platform_version.eq(record.platform_version),
                local_backups::key_generation.eq(i32::try_from(record.key_generation).unwrap_or(0)),
            ))
            .execute(conn)
            .map(|_| ())
    })
    .await
}

/// The records of local backups, newest first.
pub async fn list_backups(home: &Home, auth: &AuthenticatedClient) -> Result<BackupList> {
    require_owner(home, auth).await?;
    let local_backups = query(home, |conn| {
        local_backups::table
            .select((
                local_backups::id,
                local_backups::created_at,
                local_backups::saved_by_user_id,
                local_backups::saved_by_email,
                local_backups::bytes,
                local_backups::platform_version,
                local_backups::key_generation,
            ))
            .order((local_backups::created_at.desc(), local_backups::id))
            .load::<RecordRow>(conn)
    })
    .await?
    .into_iter()
    .map(LocalBackupRecord::from)
    .collect();
    let key_generation = backup_key::current_public_key(&home.db)
        .await
        .map_err(Error::internal)?
        .map(|key| key.generation);
    Ok(BackupList {
        key_generation,
        local_backups,
    })
}

/// Deletes the record of a local backup. The file is wherever the Owner
/// saved it, and stays there.
pub async fn delete_local_backup(
    home: &Home,
    auth: &AuthenticatedClient,
    backup_id: &str,
) -> Result<Uuid> {
    require_owner(home, auth).await?;
    let not_found =
        || Error::not_found("backup_not_found", "There is no such local backup record.");
    let id = Uuid::parse_str(backup_id).map_err(|_| not_found())?;
    let deleted = query(home, move |conn| {
        diesel::delete(local_backups::table.find(id)).execute(conn)
    })
    .await?;
    if deleted == 0 {
        return Err(not_found());
    }
    Ok(id)
}

// ---- Saving ----

struct Download {
    id: Uuid,
    access_client_id: Uuid,
    saved_by: SavedBy,
    pieces: mpsc::Receiver<Vec<u8>>,
    backup: Option<tokio::task::JoinHandle<std::result::Result<BackupSummary, ArchiverError>>>,
    next_offset: u64,
    last: Option<LocalBackupPiece>,
    touched: Instant,
}

/// Starts a local backup for the calling Owner's Access Client to read.
pub async fn save_local_backup(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<LocalBackupStarted> {
    let owner = require_owner(home, auth).await?;
    let mut download = home.home_backups.download.lock().await;
    // A finished save waits only for a retry of its last piece.
    let saving = download
        .as_ref()
        .is_some_and(|download| !download.last.as_ref().is_some_and(|last| last.done));
    if saving || home.backup_activity.running() {
        return Err(busy());
    }
    let key = header_for_new_backup(home).await?;
    let (send, pieces) = mpsc::channel(STREAM_AHEAD);
    let sink = Box::new(move |bytes: &[u8]| {
        send.blocking_send(bytes.to_vec())
            .map_err(|_| "the Owner's device stopped reading the backup".to_string())
    });
    let job_home = home.clone();
    let backup =
        tokio::spawn(
            async move { take_backup(&job_home, key, BackupDestination::Stream, sink).await },
        );
    let id = Uuid::new_v4();
    *download = Some(Download {
        id,
        access_client_id: auth.access_client_id,
        saved_by: SavedBy {
            user_id: owner.user_id,
            email: owner.email,
        },
        pieces,
        backup: Some(backup),
        next_offset: 0,
        last: None,
        touched: Instant::now(),
    });
    drop(download);
    watch_download(home.clone(), id);
    Ok(LocalBackupStarted { download_id: id })
}

async fn header_for_new_backup(home: &Home) -> Result<BackupKeyHeader> {
    backup_key::ensure(home).await.map_err(Error::internal)?;
    backup_key::header_for_new_backup(home)
        .await
        .map_err(Error::internal)?
        .ok_or_else(|| Error::conflict("home_unclaimed", "This Home has no Owner yet."))
}

fn busy() -> Error {
    archiver_error(&ArchiverError::Busy)
}

/// The piece of the local backup at `offset`: the next one, or the last
/// one again for a retry.
pub async fn read_local_backup(
    home: &Home,
    auth: &AuthenticatedClient,
    download_id: &str,
    offset: u64,
) -> Result<LocalBackupPiece> {
    require_owner(home, auth).await?;
    let mut slot = home.home_backups.download.lock().await;
    let not_found = || {
        Error::not_found(
            "backup_download_not_found",
            "This backup is no longer being saved. Save it again.",
        )
    };
    let download = slot
        .as_mut()
        .filter(|download| {
            download.id.to_string() == download_id
                && download.access_client_id == auth.access_client_id
        })
        .ok_or_else(not_found)?;
    download.touched = Instant::now();
    if let Some(last) = download.last.as_ref().filter(|last| last.offset == offset) {
        return Ok(last.clone());
    }
    if offset != download.next_offset {
        return Err(Error::bad_request(
            "backup_offset_mismatch",
            format!("The next piece starts at {}.", download.next_offset),
        ));
    }
    if download.last.as_ref().is_some_and(|last| last.done) {
        return Err(Error::bad_request(
            "backup_offset_mismatch",
            "The whole backup was already sent.",
        ));
    }
    let mut data = Vec::new();
    let mut ended = false;
    while data.len() < PIECE_BYTES {
        match download.pieces.recv().await {
            Some(bytes) => data.extend_from_slice(&bytes),
            None => {
                ended = true;
                break;
            }
        }
    }
    let mut record = None;
    if ended {
        let finished = match download.backup.take() {
            Some(job) => job
                .await
                .unwrap_or_else(|error| Err(ArchiverError::Failed(error.to_string()))),
            None => Err(ArchiverError::Failed("the backup already ended".into())),
        };
        let summary = match finished {
            Ok(summary) => summary,
            Err(error) => {
                *slot = None;
                return Err(archiver_error(&error));
            }
        };
        let saved = LocalBackupRecord {
            id: Uuid::new_v4(),
            created_at: Utc
                .timestamp_opt(i64::try_from(summary.created_at).unwrap_or(0), 0)
                .single()
                .unwrap_or_else(Utc::now),
            saved_by: download.saved_by.clone(),
            bytes: summary.bytes,
            platform_version: summary.platform_version,
            key_generation: summary.key_generation,
        };
        insert_record(home, saved.clone()).await?;
        record = Some(saved);
    }
    let piece = LocalBackupPiece {
        download_id: download.id,
        offset,
        data: b64url_encode(&data),
        done: ended,
        backup: record,
    };
    download.next_offset = offset + data.len() as u64;
    download.last = Some(piece.clone());
    // Waiting on the Archiver for the piece isn't idling.
    download.touched = Instant::now();
    Ok(piece)
}

/// Drops a save nobody reads any more, which ends the Archiver's job. A
/// finished save stays only until its last piece could be asked for again.
fn watch_download(home: Home, id: Uuid) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(home.home_backups.idle_check()).await;
            let mut slot = home.home_backups.download.lock().await;
            match slot.as_ref() {
                Some(download) if download.id == id => {
                    if download.touched.elapsed() >= home.home_backups.idle_limit {
                        *slot = None;
                        return;
                    }
                }
                _ => return,
            }
        }
    });
}

// ---- Restoring ----

struct Upload {
    id: Uuid,
    /// The Owner's Access Client; `None` for Restore a Home on an unclaimed
    /// Controller, where the upload ID is the credential.
    access_client_id: Option<Uuid>,
    supplied: Option<SuppliedBackupKey>,
    /// The Owner confirmed the Controller the backup came from is retired.
    previous_controller_retired: bool,
    received: u64,
    stage: Stage,
    touched: Instant,
}

enum Stage {
    /// The header hasn't fully arrived.
    Header(Vec<u8>),
    /// Streaming to the Archiver.
    Streaming {
        archive: mpsc::Sender<Piece>,
        job: tokio::task::JoinHandle<std::result::Result<(), ArchiverError>>,
    },
}

enum Piece {
    Data(Vec<u8>),
    End,
}

/// What the Owner confirmed before a restore.
#[derive(Debug, Clone, Copy, Default)]
pub struct RestoreConfirmation {
    /// Restoring replaces this Home.
    pub confirm: bool,
    /// The Controller a backup of another Controller came from is retired,
    /// so it never answers for the restored Home (ADR-0013). Needed only
    /// for such a backup.
    pub previous_controller_retired: bool,
}

/// Starts restoring a backup file onto this Controller, replacing the
/// Home. Owner-only, after the Owner confirms. `key` is needed only when
/// this Controller doesn't hold the backup's key.
pub async fn begin_restore(
    home: &Home,
    auth: &AuthenticatedClient,
    confirmation: RestoreConfirmation,
    key: RestoreKey,
) -> Result<RestoreUpload> {
    require_owner(home, auth).await?;
    if !confirmation.confirm {
        return Err(Error::bad_request(
            "confirmation_required",
            "Restoring replaces this Home. Confirm to go on.",
        ));
    }
    start_upload(
        home,
        Some(auth.access_client_id),
        key.supplied()?,
        confirmation.previous_controller_retired,
    )
    .await
}

/// Restore a Home: on an unclaimed Controller whose Claim window is open,
/// instead of the First-Owner claim. `supplied` came sealed to this
/// Controller in a pairing run. The backup is always another Controller's,
/// so the Owner must have confirmed that one is retired.
pub async fn begin_home_restore(
    home: &Home,
    supplied: Option<SuppliedBackupKey>,
    previous_controller_retired: bool,
) -> Result<RestoreUpload> {
    require_claim_window(home).await?;
    if !previous_controller_retired {
        return Err(retirement_confirmation_required());
    }
    start_upload(home, None, supplied, true).await
}

pub(crate) fn retirement_confirmation_required() -> Error {
    Error::bad_request(
        "retirement_confirmation_required",
        "This backup is of another Controller. Turn that Controller off for good, then confirm \
         it's retired, so it never answers for this Home again.",
    )
}

pub(crate) async fn require_claim_window(home: &Home) -> Result<()> {
    if crate::pairing::claim::is_claimable(&home.db, Utc::now())
        .await
        .map_err(Error::internal)?
    {
        Ok(())
    } else {
        Err(Error::forbidden(
            "claim_window_closed",
            "Restore a Home works only on an unclaimed Controller while its Claim window is open.",
        ))
    }
}

/// Whether a file restore is being uploaded.
pub(crate) fn restoring(home: &Home) -> bool {
    home.home_backups
        .upload
        .try_lock()
        .map_or(true, |slot| slot.is_some())
}

async fn start_upload(
    home: &Home,
    access_client_id: Option<Uuid>,
    supplied: Option<SuppliedBackupKey>,
    previous_controller_retired: bool,
) -> Result<RestoreUpload> {
    let mut slot = home.home_backups.upload.lock().await;
    if slot.is_some() || home.backup_activity.running() || home.cloud_backups.restoring() {
        return Err(busy());
    }
    let id = Uuid::new_v4();
    *slot = Some(Upload {
        id,
        access_client_id,
        supplied,
        previous_controller_retired,
        received: 0,
        stage: Stage::Header(Vec::new()),
        touched: Instant::now(),
    });
    drop(slot);
    watch_upload(home.clone(), id);
    Ok(RestoreUpload {
        upload_id: id,
        piece_bytes: PIECE_BYTES,
    })
}

/// One piece of the backup file being restored, from `offset`. `last`
/// ends the file: its answer comes once the Archiver accepts the archive.
/// A piece that ends where Core already is was a retry, and changes
/// nothing. `access_client_id` is the Owner's, or `None` for Restore a
/// Home on an unclaimed Controller.
pub async fn upload_restore_piece(
    home: &Home,
    access_client_id: Option<Uuid>,
    upload_id: &str,
    offset: u64,
    data: &str,
    last: bool,
) -> Result<RestoreProgress> {
    let bytes = b64url_decode(data)
        .ok_or_else(|| Error::bad_request("invalid_restore_piece", "data is not base64url"))?;
    if bytes.len() > PIECE_BYTES {
        return Err(Error::bad_request(
            "invalid_restore_piece",
            format!("A piece carries at most {PIECE_BYTES} bytes."),
        ));
    }
    let mut slot = home.home_backups.upload.lock().await;
    let upload = slot
        .as_mut()
        .filter(|upload| {
            upload.id.to_string() == upload_id && upload.access_client_id == access_client_id
        })
        .ok_or_else(|| {
            Error::not_found(
                "restore_upload_not_found",
                "This restore is no longer waiting for the file. Start again.",
            )
        })?;
    upload.touched = Instant::now();
    let end = offset + bytes.len() as u64;
    if end == upload.received && offset < upload.received && !last {
        return Ok(RestoreProgress::Received {
            received: upload.received,
        });
    }
    if offset != upload.received {
        return Err(Error::bad_request(
            "restore_offset_mismatch",
            format!("The next piece starts at {}.", upload.received),
        )
        .with_details(Some(serde_json::json!({ "received": upload.received }))));
    }
    let result = take_piece(home, upload, bytes, last).await;
    match result {
        Ok(RestoreProgress::Received { received }) => {
            upload.received = received;
            // Waiting on the Archiver to take the piece isn't idling.
            upload.touched = Instant::now();
            Ok(RestoreProgress::Received { received })
        }
        other => {
            *slot = None;
            other
        }
    }
}

async fn take_piece(
    home: &Home,
    upload: &mut Upload,
    bytes: Vec<u8>,
    last: bool,
) -> Result<RestoreProgress> {
    let received = upload.received + bytes.len() as u64;
    if received > home.home_backups.restore_cap {
        return Err(archiver_error(&ArchiverError::TooLarge));
    }
    if let Stage::Header(prefix) = &mut upload.stage {
        prefix.extend_from_slice(&bytes);
        let Some((header, release)) = read_header(prefix)? else {
            if last {
                return Err(not_a_backup());
            }
            return Ok(RestoreProgress::Received { received });
        };
        refuse_newer_release(home, release).await?;
        refuse_unknown_signer(home, &header)?;
        if header.controller_id != home.identity.controller_id
            && !upload.previous_controller_retired
        {
            return Err(retirement_confirmation_required());
        }
        let key = backup_key::restore_key(home, &header, upload.supplied.take()).await?;
        let carry_over = carry_over(
            home,
            &header.controller_id,
            upload.access_client_id.is_none(),
        )
        .await?;
        let (archive, pieces) = mpsc::channel(8);
        archive
            .send(Piece::Data(std::mem::take(prefix)))
            .await
            .map_err(|_| Error::internal("the restore stream closed"))?;
        let job_home = home.clone();
        let job = tokio::spawn(async move {
            let input = Box::new(PieceReader {
                pieces,
                current: Vec::new(),
                position: 0,
                ended: false,
            });
            restore_backup(&job_home, key, input, carry_over).await
        });
        upload.stage = Stage::Streaming { archive, job };
    } else if let Stage::Streaming { archive, .. } = &upload.stage
        && archive.send(Piece::Data(bytes)).await.is_err()
    {
        // The Archiver stopped reading: its answer says why.
        return finish(upload).await.and(Err(Error::internal(
            "the Archiver stopped reading the backup",
        )));
    }
    if !last {
        return Ok(RestoreProgress::Received { received });
    }
    if access_client_is_unclaimed(upload) {
        require_claim_window(home).await?;
    }
    if let Stage::Streaming { archive, .. } = &upload.stage {
        let _ = archive.send(Piece::End).await;
    }
    finish(upload).await
}

/// Restores an archive as it downloads (a Cloud backup), as if an Owner's
/// client sent it in pieces: the header picks the key, then the archive
/// streams to the Archiver. `progress` hears how much has arrived. Answers
/// once the Archiver accepts it; a download that breaks off fails, and the
/// Archiver, missing the archive's end, stops nothing.
pub(crate) async fn restore_from_download(
    home: &Home,
    access_client_id: Option<Uuid>,
    supplied: Option<SuppliedBackupKey>,
    previous_controller_retired: bool,
    mut download: mpsc::Receiver<std::result::Result<Vec<u8>, String>>,
    progress: impl Fn(u64),
) -> Result<RestoreProgress> {
    let mut upload = Upload {
        id: Uuid::new_v4(),
        access_client_id,
        supplied,
        previous_controller_retired,
        received: 0,
        stage: Stage::Header(Vec::new()),
        touched: Instant::now(),
    };
    loop {
        match download.recv().await {
            Some(Ok(bytes)) => {
                if let RestoreProgress::Received { received } =
                    take_piece(home, &mut upload, bytes, false).await?
                {
                    upload.received = received;
                    progress(received);
                }
            }
            Some(Err(error)) => {
                return Err(Error::service_unavailable(
                    "cloud_download_failed",
                    format!("The Cloud backup's download broke off: {error}"),
                ));
            }
            None => return take_piece(home, &mut upload, Vec::new(), true).await,
        }
    }
}

/// Refuses on a claimed Controller.
pub(crate) async fn require_unclaimed(home: &Home) -> Result<()> {
    let claimed = crate::pairing::claim::status(&home.db, Utc::now())
        .await
        .map_err(Error::internal)?;
    if matches!(claimed, crate::pairing::claim::ClaimStatus::Claimed { .. }) {
        return Err(Error::forbidden(
            "home_claimed",
            "This Controller has a Home. Ask it as an Owner.",
        ));
    }
    Ok(())
}

/// Refuses a backup whose header names an identity key that isn't its
/// Controller's (S5). The Archiver refuses the archive unless its signature
/// verifies under that key, before the Home stops; this makes sure the key
/// is the Controller's own. A backup of this Controller must name this
/// Controller's identity key. Another Controller's must name the key its
/// Controller ID derives from (ADR-0041), which no other key can.
fn refuse_unknown_signer(home: &Home, header: &BackupKeyHeader) -> Result<()> {
    let own = home.identity.controller_id == header.controller_id;
    let signer_is_its_controller = if own {
        header.identity_key == home.identity.keypair.signing_key.verifying_key().to_bytes()
    } else {
        crate::crypto::derive_controller_id(&header.identity_key) == header.controller_id
    };
    if signer_is_its_controller {
        Ok(())
    } else {
        Err(archiver_error(&ArchiverError::Damaged))
    }
}

/// Refuses a backup from a Release newer than the installed one, from its
/// header, before the rest of the file is sent. When the Updater can't say
/// which Release is installed, the Archiver's own check decides.
async fn refuse_newer_release(home: &Home, platform_version: String) -> Result<()> {
    let updater = home.updater.clone();
    let installed = tokio::task::spawn_blocking(move || updater.status_check())
        .await
        .ok()
        .and_then(|status| status.ok())
        .map(|status| status.platform_version);
    let newer = installed.is_some_and(|installed| {
        match (
            PlatformVersion::parse(&platform_version),
            PlatformVersion::parse(&installed),
        ) {
            (Some(backup), Some(installed)) => backup > installed,
            _ => false,
        }
    });
    if newer {
        return Err(archiver_error(&ArchiverError::NewerRelease {
            platform_version,
        }));
    }
    Ok(())
}

/// A Platform version, `0.MINOR.PATCH` or `0.MINOR.PATCH-canary.N`, ordered
/// by semver precedence as the Updater orders them (`updater::version`,
/// which ADR-0038 keeps out of Core's reach).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct PlatformVersion {
    minor: u64,
    patch: u64,
    /// A Release candidate comes before its plain version.
    candidate: CandidateStage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum CandidateStage {
    Candidate(u64),
    Plain,
}

impl PlatformVersion {
    /// `None` for any other form, which leaves the check to the Archiver.
    fn parse(version: &str) -> Option<Self> {
        let number = |text: &str| -> Option<u64> {
            let digits = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
            if !digits || (text.len() > 1 && text.starts_with('0')) {
                return None;
            }
            text.parse().ok()
        };
        let (core, candidate) = match version.split_once('-') {
            None => (version, CandidateStage::Plain),
            Some((core, suffix)) => {
                let n = number(suffix.strip_prefix("canary.")?).filter(|n| *n > 0)?;
                (core, CandidateStage::Candidate(n))
            }
        };
        let (minor, patch) = core.strip_prefix("0.")?.split_once('.')?;
        Some(Self {
            minor: number(minor)?,
            patch: number(patch)?,
            candidate,
        })
    }
}

fn access_client_is_unclaimed(upload: &Upload) -> bool {
    upload.access_client_id.is_none()
}

async fn finish(upload: &mut Upload) -> Result<RestoreProgress> {
    let stage = std::mem::replace(&mut upload.stage, Stage::Header(Vec::new()));
    let Stage::Streaming { archive, job } = stage else {
        return Err(not_a_backup());
    };
    drop(archive);
    job.await
        .unwrap_or_else(|error| Err(ArchiverError::Failed(error.to_string())))
        .map(|()| RestoreProgress::Started)
        .map_err(|error| archiver_error(&error))
}

/// Drops a restore nobody sends to any more. The Archiver loses its input
/// before the end, so it stops nothing.
fn watch_upload(home: Home, id: Uuid) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(home.home_backups.idle_check()).await;
            let mut slot = home.home_backups.upload.lock().await;
            match slot.as_ref() {
                Some(upload) if upload.id == id => {
                    if upload.touched.elapsed() >= home.home_backups.idle_limit {
                        *slot = None;
                        return;
                    }
                }
                _ => return,
            }
        }
    });
}

/// Reads the pieces Core passes on. A stream that closes without its end
/// fails, so the Archiver never restores a cut-off archive.
struct PieceReader {
    pieces: mpsc::Receiver<Piece>,
    current: Vec<u8>,
    position: usize,
    ended: bool,
}

impl Read for PieceReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        while self.position == self.current.len() {
            if self.ended {
                return Ok(0);
            }
            match self.pieces.blocking_recv() {
                Some(Piece::Data(bytes)) => {
                    self.current = bytes;
                    self.position = 0;
                }
                Some(Piece::End) => self.ended = true,
                None => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "the restore was abandoned",
                    ));
                }
            }
        }
        let taken = out.len().min(self.current.len() - self.position);
        out[..taken].copy_from_slice(&self.current[self.position..self.position + taken]);
        self.position += taken;
        Ok(taken)
    }
}

/// The last restore's outcome, for an Owner once Core is back.
pub async fn restore_outcome(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<Option<RestoreOutcome>> {
    require_owner(home, auth).await?;
    outcome(home).await
}

async fn outcome(home: &Home) -> Result<Option<RestoreOutcome>> {
    last_restore(home)
        .await
        .map(|last| last.map(|last| last.outcome))
        .map_err(|error| archiver_error(&error))
}

/// What the Home a restore replaces hands to the restored one, through the
/// Archiver.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CarryOver {
    /// Tells this restore from any other, so the restored Home raises its
    /// identity epoch for it once.
    restore_id: Uuid,
    /// The replaced Home's identity epoch, or for another Controller's
    /// backup the epoch Convex says that Controller runs at, if higher. The
    /// restored Home moves past it.
    identity_epoch: u64,
    tombstones: Vec<crate::pairing::tombstones::ArchivedAccessClientTombstone>,
    /// A Restore a Home onto an unclaimed Controller: the restored Home
    /// tells how it went before anyone signs in ([`home_restore_outcome`]).
    #[serde(default)]
    home_restore: bool,
}

/// The settings key holding the restore the identity epoch was last raised
/// for. A backup's own copy never names the restore of that backup.
const EPOCH_RAISED_FOR_RESTORE_SETTING: &str = "identity_epoch_raised_for_restore";

/// What this Home hands the one a restore of `controller_id`'s backup
/// makes. For another Controller's backup the restored Home must move past
/// the epoch that Controller runs at now, which only Convex knows: the
/// backup may be older than its last restore in place (P3). Refuses rather
/// than guess when Convex can't say.
async fn carry_over(home: &Home, controller_id: &str, home_restore: bool) -> Result<Vec<u8>> {
    let retired_epoch = if controller_id == home.identity.controller_id {
        0
    } else {
        retired_epoch(home, controller_id).await?
    };
    let conn = home
        .db
        .get()
        .await
        .map_err(|e| Error::internal(format!("db pool error: {e}")))?;
    let carried = conn
        .interact(move |conn| -> std::result::Result<CarryOver, String> {
            Ok(CarryOver {
                restore_id: Uuid::new_v4(),
                identity_epoch: crate::identity::identity_epoch_on(conn)?.max(retired_epoch),
                tombstones: crate::pairing::tombstones::load_tombstones_on(conn)
                    .map_err(|e| e.to_string())?,
                home_restore,
            })
        })
        .await
        .map_err(|e| Error::internal(format!("db interact error: {e}")))?
        .map_err(Error::internal)?;
    serde_json::to_vec(&carried).map_err(|e| Error::internal(e.to_string()))
}

async fn retired_epoch(home: &Home, controller_id: &str) -> Result<u64> {
    let unknown = |why: String| {
        Error::service_unavailable(
            "retired_epoch_unknown",
            format!(
                "Convex couldn't say which identity epoch the backup's Controller runs at \
                 ({why}), so the restored Home might not replace it. Connect this \
                 Controller to the internet and try again."
            ),
        )
    };
    let link = home
        .cloud_backups
        .link()
        .map_err(|error| unknown(error.to_string()))?;
    link.identity_epoch(controller_id)
        .await
        .map(|epoch| epoch.unwrap_or(0))
        .map_err(|error| unknown(error.to_string()))
}

/// Applies what the Home a restore replaced handed over. Core runs it at
/// start, before it serves anyone, and running it again changes nothing.
///
/// - Its Access Client tombstones, so an Access Client revoked after the
///   backup was made stays revoked.
/// - Unless the restore failed and brought the replaced Home back, a new
///   identity epoch past both the backup's and the replaced Home's
///   (ADR-0013): the restored Home is a new Controller instance, and Convex
///   refuses the one it replaced once the restored Home publishes under it.
///   Access Clients learn it from the republished Membership routing
///   projections, or from the signed `retired_epoch` refusal.
pub async fn keep_after_restore(home: &Home) -> std::result::Result<(), String> {
    keep_after_restore_on(&home.db, &home.archiver).await
}

/// [`keep_after_restore`], before Core has built its Home: the restored
/// Core loads its identity at the raised epoch.
pub async fn keep_after_restore_on(
    db: &crate::DbPool,
    archiver: &Arc<dyn ArchiverControl>,
) -> std::result::Result<(), String> {
    let Some(last) = last_restore_from(archiver)
        .await
        .map_err(|error| error.to_string())?
    else {
        return Ok(());
    };
    if last.carry_over.is_empty() {
        return Ok(());
    }
    let carried: CarryOver = serde_json::from_slice(&last.carry_over)
        .map_err(|error| format!("the restore's carry-over is unreadable: {error}"))?;
    let restored = !matches!(last.outcome, RestoreOutcome::Failed { .. });
    let conn = db.get().await.map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        conn.transaction(|conn| -> std::result::Result<(), anyhow::Error> {
            crate::pairing::tombstones::restore_tombstones_on(conn, &carried.tombstones)?;
            if restored {
                raise_identity_epoch_on(conn, &carried).map_err(anyhow::Error::msg)?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
    .map_err(|error| error.to_string())
}

/// How often a restored Core asks whether its restore was kept.
const RESTORE_POLL: Duration = Duration::from_secs(1);
/// The longest a restore keeps the restored Core running before the
/// Archiver keeps it or brings the replaced Home back: a little past the
/// Archiver's ten-minute health gate limit. A restored Core still running
/// after that was kept, even if the outcome never says so.
const RESTORE_COMMIT_LIMIT: Duration = Duration::from_secs(11 * 60);

/// Returns once this Core's Home is the one that stays: at once, unless a
/// restore is still running. The restored Core runs during the Archiver's
/// health gate, and Convex must not hear of its new identity epoch until the
/// restore is kept, or a Home brought back after a failed gate would find
/// itself retired (NEM-147).
pub async fn until_restore_commits(home: &Home) {
    let started = Instant::now();
    while started.elapsed() < RESTORE_COMMIT_LIMIT {
        match last_restore(home).await {
            Ok(Some(LastRestore {
                outcome: RestoreOutcome::Running { .. },
                ..
            })) => tokio::time::sleep(RESTORE_POLL).await,
            _ => return,
        }
    }
    tracing::warn!("the restore never said it finished; going live as the restored Home");
}

fn raise_identity_epoch_on(
    conn: &mut PgConnection,
    carried: &CarryOver,
) -> std::result::Result<(), String> {
    use crate::identity::{IDENTITY_EPOCH_SETTING, get_string, identity_epoch_on, set_string};
    let restore_id = carried.restore_id.to_string();
    if get_string(conn, EPOCH_RAISED_FOR_RESTORE_SETTING)?.as_deref() == Some(&restore_id) {
        return Ok(());
    }
    let next = identity_epoch_on(conn)?.max(carried.identity_epoch) + 1;
    set_string(conn, IDENTITY_EPOCH_SETTING, &next.to_string())?;
    set_string(conn, EPOCH_RAISED_FOR_RESTORE_SETTING, &restore_id)?;
    tracing::info!(
        identity_epoch = next,
        "raised the identity epoch for a restored Home"
    );
    Ok(())
}

/// The last restore's outcome on an unclaimed Controller, where a Restore a
/// Home that failed brought the unclaimed Controller back, or on the Home a
/// Restore a Home just brought, which runs during the Archiver's health
/// gate before it is kept.
pub async fn home_restore_outcome(home: &Home) -> Result<Option<RestoreOutcome>> {
    require_unclaimed_or_home_restored(home).await?;
    outcome(home).await
}

/// Refuses on a claimed Controller, unless its Home came from a Restore a
/// Home: the Owner's client reads how that went before anyone signs in.
pub(crate) async fn require_unclaimed_or_home_restored(home: &Home) -> Result<()> {
    let Err(refused) = require_unclaimed(home).await else {
        return Ok(());
    };
    match last_restore(home).await {
        Ok(Some(last)) if was_home_restore(&last.carry_over) => Ok(()),
        _ => Err(refused),
    }
}

fn was_home_restore(carry_over: &[u8]) -> bool {
    serde_json::from_slice::<CarryOver>(carry_over).is_ok_and(|carried| carried.home_restore)
}

/// The error an Owner's client reads for `error`. A newer Release names
/// itself in `details.platformVersion`, so the client can offer to install
/// it and try again.
pub fn archiver_error(error: &ArchiverError) -> Error {
    let message = match error {
        ArchiverError::Busy => "A backup, restore or Update is already running.".to_string(),
        ArchiverError::UpdateRunning => "An Update is running. Try again after it.".to_string(),
        ArchiverError::InMaintenance => "The Home is in Maintenance mode.".to_string(),
        ArchiverError::TooLarge => {
            "The backup is larger than 4 GiB. Lower the History budget, then try again.".to_string()
        }
        ArchiverError::NewerRelease { platform_version } => format!(
            "This backup is from Release {platform_version}. Install it on this Controller, then restore again."
        ),
        ArchiverError::WrongKey => "That Backup key doesn't open this backup.".to_string(),
        ArchiverError::NotAnArchive => "That file isn't a Home backup.".to_string(),
        ArchiverError::Damaged => "The backup is damaged.".to_string(),
        other => other.to_string(),
    };
    let details = match error {
        ArchiverError::NewerRelease { platform_version } => {
            Some(serde_json::json!({ "platformVersion": platform_version }))
        }
        _ => None,
    };
    let error_kind = match error {
        ArchiverError::Unavailable(_) | ArchiverError::Busy | ArchiverError::UpdateRunning => {
            crate::error::ErrorKind::ServiceUnavailable
        }
        ArchiverError::Failed(_)
        | ArchiverError::RolledBack(_)
        | ArchiverError::RollbackFailed(_)
        | ArchiverError::ReleaseUnknown => crate::error::ErrorKind::Internal,
        _ => crate::error::ErrorKind::BadRequest,
    };
    Error::new(error_kind, error.code(), message).with_details(details)
}

fn not_a_backup() -> Error {
    archiver_error(&ArchiverError::NotAnArchive)
}

// ---- The archive header ----

/// The archive header (ADR-0049) at the start of `prefix`: the key it names
/// and the Release it was taken on. `None` until the whole header has
/// arrived.
fn read_header(prefix: &[u8]) -> Result<Option<(BackupKeyHeader, String)>> {
    use nemu_backup_format::ArchiveError;
    let header = match nemu_backup_format::header_in(prefix) {
        Ok(Some((header, _))) => header,
        Ok(None) => return Ok(None),
        Err(ArchiveError::UnsupportedFormat(_)) => {
            return Err(archiver_error(&ArchiverError::UnsupportedFormat));
        }
        Err(_) => return Err(not_a_backup()),
    };
    let decode_32 = |text: &str| {
        BASE64
            .decode(text)
            .ok()
            .and_then(|key| <[u8; 32]>::try_from(key).ok())
    };
    let public_key = decode_32(&header.public_key).ok_or_else(not_a_backup)?;
    let identity_key = decode_32(&header.identity_key).ok_or_else(not_a_backup)?;
    let recovery_wrap = header
        .recovery_wrap
        .map(|wrap| BASE64.decode(wrap).map_err(|_| not_a_backup()))
        .transpose()?;
    Ok(Some((
        BackupKeyHeader {
            controller_id: header.controller_id,
            identity_key,
            generation: header.key_generation,
            public_key,
            recovery_wrap,
        },
        header.release.platform_version,
    )))
}

impl std::fmt::Debug for HomeBackups {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HomeBackups").finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::PlatformVersion;

    fn newer(a: &str, b: &str) -> bool {
        PlatformVersion::parse(a).unwrap() > PlatformVersion::parse(b).unwrap()
    }

    #[test]
    fn platform_versions_order_as_releases_do() {
        assert!(newer("0.5.0", "0.4.10"));
        assert!(newer("0.4.10", "0.4.9"));
        assert!(newer("0.5.0", "0.5.0-canary.3"));
        assert!(newer("0.5.0-canary.10", "0.5.0-canary.9"));
        assert!(newer("0.5.0-canary.1", "0.4.10"));
        assert!(!newer("0.4.10", "0.4.10"));
        for malformed in [
            "1.0.0",
            "0.4",
            "0.04.1",
            "0.4.1-beta.1",
            "0.4.1-canary.0",
            "",
        ] {
            assert_eq!(PlatformVersion::parse(malformed), None, "{malformed}");
        }
    }
}
