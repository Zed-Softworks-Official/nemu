//! NEM-146: Owners save the whole Home as a local backup file and restore
//! one, on this Controller or, during the Claim window, onto new hardware.
//! Driven through Core's sealed request handler and pairing handshakes.
//!
//! The Archiver is faked, but its archives are real: it writes them with
//! the `archiver` crate's format, so the header Core reads and the key Core
//! picks are checked by actually opening the archive. That a restored
//! archive brings back the same Home is the Archiver's own tests.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::io::{Read, Write};
use std::sync::Mutex;

use archiver::archive::{ArchiveReader, ArchiveRelease, ArchiveWriter, HeaderFields, read_header};
use chrono::Utc;
use serde_json::{Value, json};

use nemu_home::archiver_control::{
    ArchiverControl, ArchiverError, BackupDestination, BackupEvents, BackupPrivateKey,
    BackupSummary, LastRestore, RestoreArchive, RestoreEvents, RestoreOutcome, RestoreSummary,
    StoredUpload,
};
use nemu_home::backup_key::{BackupKeyHeader, wrap_context};
use nemu_home::cloud_backups::{
    CloudBackupLink, CloudError, CloudStatus, Download, RecordedUpload,
};
use nemu_home::pairing::claim;
use nemu_home::relay_crypto::hpke;
use nemu_home::relay_crypto::local_pairing::{RestoreKeyPayload, seal_restore_key_with_ikm};
use nemu_home::relay_crypto::recovery_key::{RecoveryKey, wrap_to_recovery_key};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_decode_32, b64url_encode};
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
};

use super::fixture::{CONTROLLER_ID, Client, Home, body_of, code, identity_body, pair};
use super::local_pairing_tests::start;
use super::system_status_tests::{Household, household};

pub(super) const RELEASE: &str = "0.4.10";
/// What the fake Archiver backs up: enough for a few restore pieces.
pub(super) const HOME_BYTES: usize = 1536 * 1024 + 123;
/// A Home whose saved file spans more than one piece.
const LARGE_HOME_BYTES: usize = 5 * 1024 * 1024 + 123;
/// What the client sends per restore piece in these tests.
const UPLOAD_PIECE: usize = 1024 * 1024;

/// What the fake Archiver restored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Restored {
    pub(super) controller_id: String,
    pub(super) key_generation: u32,
    pub(super) payload: Vec<u8>,
}

/// The Archiver, writing and reading real archives.
pub(super) struct FakeArchiver {
    /// How big a Home it backs up.
    pub(super) home_bytes: std::sync::atomic::AtomicUsize,
    /// The key each backup was encrypted to.
    pub(super) backups: Mutex<Vec<BackupKeyHeader>>,
    pub(super) restored: Mutex<Vec<Restored>>,
    /// The next restore fails with this once it has the archive.
    refuse: Mutex<Option<ArchiverError>>,
    /// The next backup waits this long before its first data.
    slow_start: Mutex<Option<std::time::Duration>>,
    /// The next restore waits this long before it reads its archive.
    slow_read: Mutex<Option<std::time::Duration>>,
    pub(super) last: Mutex<Option<LastRestore>>,
    /// Each uploaded archive, by the URL it went to (Cloud backup).
    pub(super) uploads: Mutex<Vec<(String, Vec<u8>)>>,
    /// The next backups fail with these, in order.
    pub(super) failures: Mutex<std::collections::VecDeque<ArchiverError>>,
}

impl Default for FakeArchiver {
    fn default() -> Self {
        Self {
            home_bytes: HOME_BYTES.into(),
            backups: Mutex::default(),
            restored: Mutex::default(),
            refuse: Mutex::default(),
            slow_start: Mutex::default(),
            slow_read: Mutex::default(),
            last: Mutex::default(),
            uploads: Mutex::default(),
            failures: Mutex::default(),
        }
    }
}

pub(super) fn home_payload(bytes: usize) -> Vec<u8> {
    (0..bytes).map(|i| (i % 251) as u8).collect()
}

/// A real archive of [`home_payload`] for `key`, signed by `sign`.
pub(super) fn archive_for(
    key: &BackupKeyHeader,
    bytes: usize,
    sign: &mut archiver::archive::Signer<'_>,
) -> Vec<u8> {
    archive_on(RELEASE, key, bytes, sign)
}

/// [`archive_for`], taken on Release `platform_version`.
fn archive_on(
    platform_version: &str,
    key: &BackupKeyHeader,
    bytes: usize,
    sign: &mut archiver::archive::Signer<'_>,
) -> Vec<u8> {
    let mut archive = Vec::new();
    let mut writer = ArchiveWriter::start(
        &mut archive,
        HeaderFields {
            release: ArchiveRelease {
                platform_version: platform_version.into(),
                services: Vec::new(),
            },
            created_at: 1_700_000_000,
            controller_id: key.controller_id.clone(),
            identity_key: key.identity_key,
            recovery_wrap: key.recovery_wrap.clone(),
        },
        &archiver::keys::BackupPublicKey {
            key: key.public_key,
            generation: key.generation,
        },
        u64::MAX,
    )
    .unwrap();
    writer.write_all(&home_payload(bytes)).unwrap();
    writer.finish(sign).unwrap();
    archive
}

/// Signs as the Home `home` does.
pub(super) fn signed_by(home: &Home) -> impl FnMut(&[u8; 32]) -> Result<[u8; 64], String> {
    archiver::archive::signer(&home.state.identity.keypair.signing_key.to_bytes())
}

/// An archive for `key` that this Controller never made.
fn forged_archive(key: &BackupKeyHeader) -> Vec<u8> {
    archive_for(key, HOME_BYTES, &mut archiver::archive::signer(&[66; 32]))
}

impl ArchiverControl for FakeArchiver {
    fn backup(
        &self,
        key: &BackupKeyHeader,
        destination: &BackupDestination,
        events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError> {
        if let Some(failure) = self.failures.lock().unwrap().pop_front() {
            return Err(failure);
        }
        self.backups.lock().unwrap().push(key.clone());
        events.block_device_management();
        if let Some(wait) = self.slow_start.lock().unwrap().take() {
            std::thread::sleep(wait);
        }
        let archive = archive_for(
            key,
            self.home_bytes.load(std::sync::atomic::Ordering::Relaxed),
            &mut |digest| Ok(events.sign_archive(digest)),
        );
        let upload = match destination {
            BackupDestination::Stream => {
                for piece in archive.chunks(48 * 1024) {
                    events.data(piece).map_err(ArchiverError::Failed)?;
                }
                None
            }
            BackupDestination::Upload { url } => {
                let mut uploads = self.uploads.lock().unwrap();
                uploads.push((url.clone(), archive.clone()));
                Some(StoredUpload {
                    storage_id: format!("storage-{}", uploads.len()),
                    sha256: format!("sha256-{}", uploads.len()),
                })
            }
        };
        Ok(BackupSummary {
            bytes: archive.len() as u64,
            created_at: 1_700_000_000,
            key_generation: key.generation,
            platform_version: RELEASE.into(),
            upload,
        })
    }

    fn restore(
        &self,
        key: BackupPrivateKey,
        mut input: RestoreArchive,
        carry_over: &[u8],
        events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError> {
        if let Some(wait) = self.slow_read.lock().unwrap().take() {
            std::thread::sleep(wait);
        }
        let mut archive = Vec::new();
        input
            .read_to_end(&mut archive)
            .map_err(|error| ArchiverError::Failed(error.to_string()))?;
        if let Some(refusal) = self.refuse.lock().unwrap().take() {
            return Err(refusal);
        }
        let mut input = archive.as_slice();
        let (header, header_bytes) = read_header(&mut input).unwrap();
        let mut reader = ArchiveReader::open(
            input,
            &header,
            &header_bytes,
            &archiver::keys::BackupPrivateKey::new(*key.secret(), key.generation()),
        )
        .map_err(|_| ArchiverError::WrongKey)?;
        let mut payload = Vec::new();
        reader.read_to_end(&mut payload).unwrap();
        reader.finish().map_err(|_| ArchiverError::Damaged)?;
        events.accepted();
        self.restored.lock().unwrap().push(Restored {
            controller_id: header.controller_id,
            key_generation: key.generation(),
            payload,
        });
        *self.last.lock().unwrap() = Some(LastRestore {
            outcome: RestoreOutcome::Restored {
                started_at: 1,
                finished_at: 2,
                platform_version: RELEASE.into(),
                migrated: false,
            },
            carry_over: carry_over.to_vec(),
        });
        Ok(RestoreSummary {
            platform_version: RELEASE.into(),
            migrated: false,
        })
    }

    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError> {
        Ok(self.last.lock().unwrap().clone())
    }
    fn answers(&self) -> bool {
        true
    }
}

/// What an archive holds, opened with `key`.
fn open(archive: &[u8], key: &[u8; 32], generation: u32) -> Vec<u8> {
    let mut input = archive;
    let (header, header_bytes) = read_header(&mut input).unwrap();
    let mut reader = ArchiveReader::open(
        input,
        &header,
        &header_bytes,
        &archiver::keys::BackupPrivateKey::new(*key, generation),
    )
    .unwrap();
    let mut payload = Vec::new();
    reader.read_to_end(&mut payload).unwrap();
    payload
}

pub(super) fn with_archiver(mut home: Home) -> (Home, std::sync::Arc<FakeArchiver>) {
    let archiver = std::sync::Arc::new(FakeArchiver::default());
    home.state.archiver = archiver.clone();
    (home.rebuilt(), archiver)
}

pub(super) struct Backups {
    pub(super) home: Home,
    pub(super) owner: Client,
    pub(super) member: Client,
    pub(super) archiver: std::sync::Arc<FakeArchiver>,
}

pub(super) async fn backups() -> Backups {
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let (home, archiver) = with_archiver(home);
    Backups {
        home,
        owner,
        member,
        archiver,
    }
}

impl Backups {
    /// Saves a local backup on a Local link: the file's bytes and the last
    /// piece's reply.
    async fn save(&self) -> (Vec<u8>, Value) {
        let started = self
            .home
            .ask(&self.owner, json!({ "type": "saveLocalBackup" }))
            .await;
        let download_id = body_of(started, "localBackupStarted")["downloadId"].clone();
        let mut file = Vec::new();
        loop {
            let piece = self.read(&download_id, file.len()).await;
            let piece = body_of(piece, "localBackupPiece");
            file.extend(b64url_decode(piece["data"].as_str().unwrap()).unwrap());
            if piece["done"] == true {
                return (file, piece);
            }
        }
    }

    async fn read(&self, download_id: &Value, offset: usize) -> Value {
        self.home
            .ask(
                &self.owner,
                json!({ "type": "readLocalBackup", "downloadId": download_id, "offset": offset }),
            )
            .await
    }

    async fn list(&self) -> Value {
        body_of(
            self.home
                .ask(&self.owner, json!({ "type": "listBackups" }))
                .await,
            "backups",
        )
    }
}

/// Sends `archive` in pieces, starting with a few bytes so the header
/// arrives split. Returns the last reply, or the first refusal.
async fn upload(archive: &[u8], mut send: impl AsyncFnMut(usize, &[u8], bool) -> Value) -> Value {
    let mut offset = 0;
    let mut sizes = std::iter::once(5).chain(std::iter::repeat(UPLOAD_PIECE));
    loop {
        let size = sizes.next().unwrap().min(archive.len() - offset);
        let last = offset + size == archive.len();
        let reply = send(offset, &archive[offset..offset + size], last).await;
        if reply["type"] != "restoreProgress" || last {
            return reply;
        }
        assert_eq!(reply["state"], "received", "{reply}");
        offset += size;
        assert_eq!(reply["received"], offset);
    }
}

/// Restores `archive` onto the Owner's Home, carrying `key` fields.
async fn restore_with(backups: &Backups, archive: &[u8], key: Value) -> Value {
    restore_counting(backups, archive, key, || {}).await
}

/// [`restore_with`] with no key fields, calling `sent` for each piece sent.
async fn upload_restore(backups: &Backups, archive: &[u8], sent: impl FnMut()) -> Value {
    restore_counting(backups, archive, json!({}), sent).await
}

async fn restore_counting(
    backups: &Backups,
    archive: &[u8],
    key: Value,
    mut sent: impl FnMut(),
) -> Value {
    let mut begin = json!({ "type": "beginRestore", "confirm": true });
    begin
        .as_object_mut()
        .unwrap()
        .extend(key.as_object().unwrap().clone());
    let started = backups.home.ask(&backups.owner, begin).await;
    if started["type"] != "restoreUpload" {
        return started;
    }
    let upload_id = started["uploadId"].clone();
    upload(archive, async |offset, data, last| {
        sent();
        backups
            .home
            .ask(
                &backups.owner,
                json!({
                    "type": "uploadRestorePiece",
                    "uploadId": upload_id,
                    "offset": offset,
                    "data": b64url_encode(data),
                    "last": last,
                }),
            )
            .await
    })
    .await
}

/// `fields`, with the Owner confirming the Controller the backup came from
/// is retired.
fn retired(mut fields: Value) -> Value {
    fields["previousControllerRetired"] = json!(true);
    fields
}

/// The Backup key the Owner's Access Client holds.
pub(super) async fn owner_backup_key(backups: &Backups) -> ([u8; 32], u32) {
    let reply = backups
        .home
        .ask(&backups.owner, json!({ "type": "getBackupKey" }))
        .await;
    let body = body_of(reply, "backupKey");
    (
        b64url_decode_32(body["privateKey"].as_str().unwrap()).unwrap(),
        u32::try_from(body["generation"].as_u64().unwrap()).unwrap(),
    )
}

/// A backup made on another Controller, as new hardware sees it: its key
/// and the Recovery Key that wraps it.
pub(super) struct ForeignBackup {
    pub(super) archive: Vec<u8>,
    pub(super) key: [u8; 32],
    pub(super) recovery_key: RecoveryKey,
}

pub(super) fn foreign_backup() -> ForeignBackup {
    let recovery_key = RecoveryKey::generate();
    let key = [77u8; 32];
    let identity = ed25519_dalek::SigningKey::from_bytes(&FOREIGN_IDENTITY);
    let identity_key = identity.verifying_key().to_bytes();
    let controller_id = nemu_home::crypto::derive_controller_id(&identity_key);
    let recovery_wrap = wrap_to_recovery_key(
        &recovery_key.backup_wrap_key().public_key(),
        &wrap_context(&controller_id, 4),
        &key,
    )
    .unwrap();
    let archive = archive_for(
        &BackupKeyHeader {
            controller_id,
            identity_key,
            generation: 4,
            public_key: hpke::public_key(&key),
            recovery_wrap: Some(recovery_wrap),
        },
        HOME_BYTES,
        &mut archiver::archive::signer(&FOREIGN_IDENTITY),
    );
    ForeignBackup {
        archive,
        key,
        recovery_key,
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_saves_the_home_as_a_file_and_the_backup_is_recorded() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    backups
        .archiver
        .home_bytes
        .store(LARGE_HOME_BYTES, std::sync::atomic::Ordering::Relaxed);
    let (key, generation) = owner_backup_key(&backups).await;

    let (file, last) = backups.save().await;

    // The file is the Archiver's archive, encrypted to the Home's Backup key.
    let asked = backups.archiver.backups.lock().unwrap()[0].clone();
    assert_eq!(asked.controller_id, CONTROLLER_ID);
    assert_eq!(asked.generation, generation);
    assert_eq!(asked.public_key, hpke::public_key(&key));
    assert!(
        open(&file, &key, generation) == home_payload(LARGE_HOME_BYTES),
        "the file opens to the Home"
    );
    assert!(file.len() > nemu_home::home_backups::PIECE_BYTES);

    let record = last["backup"].clone();
    assert_eq!(record["bytes"], file.len());
    assert_eq!(record["platformVersion"], RELEASE);
    assert_eq!(record["keyGeneration"], generation);
    assert_eq!(record["savedBy"]["email"], "owner@example.com");
    assert_eq!(record["createdAt"], "2023-11-14T22:13:20Z");

    // Asking for the last piece again, as a retry does, records nothing new.
    let again = backups
        .read(
            &last["downloadId"],
            last["offset"].as_u64().unwrap() as usize,
        )
        .await;
    assert_eq!(body_of(again, "localBackupPiece"), last);

    let listed = backups.list().await;
    assert_eq!(listed["keyGeneration"], generation);
    assert_eq!(listed["localBackups"], json!([record]));

    // Deleting the record leaves the file alone; it only tidies the list.
    let deleted = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "deleteLocalBackup", "backupId": record["id"] }),
        )
        .await;
    assert_eq!(
        body_of(deleted, "localBackupDeleted")["backupId"],
        record["id"]
    );
    assert_eq!(backups.list().await["localBackups"], json!([]));
    let gone = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "deleteLocalBackup", "backupId": record["id"] }),
        )
        .await;
    assert_eq!(code(&gone), "backup_not_found", "{gone}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn members_are_refused_every_backup_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;

    for request in [
        json!({ "type": "saveLocalBackup" }),
        json!({ "type": "readLocalBackup", "downloadId": uuid::Uuid::nil(), "offset": 0 }),
        json!({ "type": "listBackups" }),
        json!({ "type": "deleteLocalBackup", "backupId": uuid::Uuid::nil() }),
        json!({ "type": "beginRestore", "confirm": true }),
        json!({
            "type": "uploadRestorePiece", "uploadId": uuid::Uuid::nil(),
            "offset": 0, "data": "", "last": true,
        }),
        json!({ "type": "getRestoreOutcome" }),
    ] {
        let reply = backups.home.ask(&backups.member, request.clone()).await;
        assert_eq!(code(&reply), "owner_required", "{request}: {reply}");
    }
    assert!(backups.archiver.backups.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn saving_and_restoring_are_refused_over_the_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;

    for request in [
        json!({ "type": "saveLocalBackup" }),
        json!({ "type": "readLocalBackup", "downloadId": uuid::Uuid::nil(), "offset": 0 }),
        json!({ "type": "beginRestore", "confirm": true }),
        json!({
            "type": "uploadRestorePiece", "uploadId": uuid::Uuid::nil(),
            "offset": 0, "data": "", "last": true,
        }),
    ] {
        let reply = backups
            .home
            .ask_over_relay(&backups.owner, request.clone())
            .await;
        assert_eq!(code(&reply), "unsupported_action", "{request}: {reply}");
        assert!(
            reply["error"]["message"]
                .as_str()
                .unwrap()
                .contains("Home network"),
            "{reply}"
        );
    }
    assert!(backups.archiver.backups.lock().unwrap().is_empty());

    // The records and the outcome are only reads, so the Relay may carry them.
    let listed = backups
        .home
        .ask_over_relay(&backups.owner, json!({ "type": "listBackups" }))
        .await;
    assert_eq!(listed["type"], "backups", "{listed}");
    let outcome = backups
        .home
        .ask_over_relay(&backups.owner, json!({ "type": "getRestoreOutcome" }))
        .await;
    assert_eq!(
        body_of(outcome, "restoreOutcome"),
        json!({ "restore": null })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restoring_its_own_backup_needs_no_key_once_the_owner_confirms() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;

    let unconfirmed = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "beginRestore", "confirm": false }),
        )
        .await;
    assert_eq!(code(&unconfirmed), "confirmation_required", "{unconfirmed}");

    let started = restore_with(&backups, &file, json!({})).await;

    assert_eq!(
        body_of(started, "restoreProgress"),
        json!({ "state": "started" })
    );
    let restored = backups.archiver.restored.lock().unwrap().clone();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].controller_id, CONTROLLER_ID);
    assert!(restored[0].payload == home_payload(HOME_BYTES));

    // Core is stopped by now on a real Controller; once it is back, the
    // Owner reads how the restore ended.
    let outcome = backups
        .home
        .ask(&backups.owner, json!({ "type": "getRestoreOutcome" }))
        .await;
    assert_eq!(
        body_of(outcome, "restoreOutcome")["restore"],
        json!({
            "state": "restored", "startedAt": 1, "finishedAt": 2,
            "platformVersion": RELEASE, "migrated": false,
        })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn new_hardware_needs_an_owner_backup_key_or_the_recovery_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    online(&backups.home);
    let foreign = foreign_backup();

    // This Controller doesn't hold the other Controller's key.
    let refused = restore_with(&backups, &foreign.archive, retired(json!({}))).await;
    assert_eq!(code(&refused), "backup_key_required", "{refused}");

    let wrong = restore_with(
        &backups,
        &foreign.archive,
        retired(json!({ "backupKey": b64url_encode(&[5u8; 32]) })),
    )
    .await;
    assert_eq!(code(&wrong), "wrong_backup_key", "{wrong}");
    let wrong = restore_with(
        &backups,
        &foreign.archive,
        retired(json!({ "recoveryKey": RecoveryKey::generate().to_display() })),
    )
    .await;
    assert_eq!(code(&wrong), "wrong_recovery_key", "{wrong}");
    assert!(backups.archiver.restored.lock().unwrap().is_empty());

    // The key from an Owner's Access Client opens it.
    let started = restore_with(
        &backups,
        &foreign.archive,
        retired(json!({ "backupKey": b64url_encode(&foreign.key) })),
    )
    .await;
    assert_eq!(started["state"], "started", "{started}");

    // So does the Recovery Key, when no Owner device is left.
    let started = restore_with(
        &backups,
        &foreign.archive,
        retired(json!({ "recoveryKey": foreign.recovery_key.to_display() })),
    )
    .await;
    assert_eq!(started["state"], "started", "{started}");

    let restored = backups.archiver.restored.lock().unwrap().clone();
    assert_eq!(restored.len(), 2);
    assert!(restored.iter().all(|restored| {
        restored.controller_id == foreign_controller_id()
            && restored.key_generation == 4
            && restored.payload == home_payload(HOME_BYTES)
    }));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_from_a_newer_release_names_the_release_to_install() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    *backups.archiver.refuse.lock().unwrap() = Some(ArchiverError::NewerRelease {
        platform_version: "0.5.0".into(),
    });

    let refused = restore_with(&backups, &file, json!({})).await;

    assert_eq!(code(&refused), "backup_newer_release", "{refused}");
    assert_eq!(refused["error"]["details"]["platformVersion"], "0.5.0");
    // The upload ended with the refusal: trying again starts a new one.
    let again = restore_with(&backups, &file, json!({})).await;
    assert_eq!(again["state"], "started", "{again}");
}

/// An Updater that knows only which Release is installed.
struct InstalledUpdater(&'static str);

impl UpdaterControl for InstalledUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Ok(ReleaseStatus {
            platform_version: self.0.into(),
            channel: "stable".into(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        })
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn switch_channel(&self, _channel: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".to_string())
    }

    fn maintenance_mode(&self) -> bool {
        false
    }

    fn open_link(&self, _client: &str, _offer: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }
}

/// NEM-476: the header names the backup's Release, so Core refuses a newer
/// one as soon as the header has arrived, not after the whole file.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_from_a_newer_release_is_refused_once_its_header_arrives() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Backups {
        mut home,
        owner,
        member,
        archiver,
    } = backups().await;
    home.state.updater = std::sync::Arc::new(InstalledUpdater(RELEASE));
    let backups = Backups {
        home: home.rebuilt(),
        owner,
        member,
        archiver,
    };
    let (own_key, generation) = owner_backup_key(&backups).await;
    let newer = archive_on(
        "0.5.0",
        &BackupKeyHeader {
            controller_id: CONTROLLER_ID.into(),
            identity_key: own_identity_key(&backups.home),
            generation,
            public_key: hpke::public_key(&own_key),
            recovery_wrap: None,
        },
        HOME_BYTES,
        &mut signed_by(&backups.home),
    );

    let mut pieces = 0;
    let refused = upload_restore(&backups, &newer, || pieces += 1).await;

    assert_eq!(code(&refused), "backup_newer_release", "{refused}");
    assert_eq!(refused["error"]["details"]["platformVersion"], "0.5.0");
    // The header is in the first full piece; the rest is never sent.
    assert_eq!(pieces, 2, "{refused}");
    assert!(backups.archiver.restored.lock().unwrap().is_empty());
    // The upload ended with the refusal: a backup from this Release goes on.
    let (file, _) = backups.save().await;
    let again = restore_with(&backups, &file, json!({})).await;
    assert_eq!(again["state"], "started", "{again}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retried_piece_changes_nothing_and_a_gap_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    let started = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "beginRestore", "confirm": true }),
        )
        .await;
    let upload_id = body_of(started, "restoreUpload")["uploadId"].clone();
    let piece = |offset: usize, size: usize, last: bool| {
        json!({
            "type": "uploadRestorePiece",
            "uploadId": upload_id,
            "offset": offset,
            "data": b64url_encode(&file[offset..offset + size]),
            "last": last,
        })
    };

    let first = backups.home.ask(&backups.owner, piece(0, 100, false)).await;
    assert_eq!(first["received"], 100, "{first}");
    let retried = backups.home.ask(&backups.owner, piece(0, 100, false)).await;
    assert_eq!(retried["received"], 100, "{retried}");
    let gap = backups
        .home
        .ask(&backups.owner, piece(200, 100, false))
        .await;
    assert_eq!(code(&gap), "restore_offset_mismatch", "{gap}");
    assert_eq!(gap["error"]["details"]["received"], 100);

    let oversized = backups
        .home
        .ask(
            &backups.owner,
            json!({
                "type": "uploadRestorePiece",
                "uploadId": upload_id,
                "offset": 100,
                "data": b64url_encode(&vec![0u8; nemu_home::home_backups::PIECE_BYTES + 1]),
                "last": false,
            }),
        )
        .await;
    assert_eq!(code(&oversized), "invalid_restore_piece", "{oversized}");

    let rest = backups
        .home
        .ask(&backups.owner, piece(100, file.len() - 100, true))
        .await;
    assert_eq!(rest["state"], "started", "{rest}");
}

/// What these tests use for the two minutes after which Core abandons an
/// untouched save or restore.
const IDLE_LIMIT: std::time::Duration = std::time::Duration::from_secs(1);

/// [`backups`], abandoning untouched transfers after [`IDLE_LIMIT`].
async fn backups_idle_after_limit() -> Backups {
    let Backups {
        mut home,
        owner,
        member,
        archiver,
    } = backups().await;
    home.state.home_backups = std::sync::Arc::new(
        nemu_home::home_backups::HomeBackups::with_idle_limit(IDLE_LIMIT),
    );
    Backups {
        home: home.rebuilt(),
        owner,
        member,
        archiver,
    }
}

/// NEM-478: a save the Owner keeps reading goes on, however long the
/// Archiver takes; one nobody reads for the idle limit is dropped, and
/// another save can start. Driven through `home_backups` itself: sealing a
/// whole piece in a debug build takes longer than these tests' idle limit.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_save_nobody_reads_is_abandoned_after_the_idle_limit() {
    use nemu_home::caller::AuthenticatedClient;
    use nemu_home::home_backups::{PIECE_BYTES, read_local_backup, save_local_backup};

    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups_idle_after_limit().await;
    // Over four pieces, so three reads leave the save unfinished.
    backups
        .archiver
        .home_bytes
        .store(4 * PIECE_BYTES, std::sync::atomic::Ordering::Relaxed);
    // Waiting on the Archiver is not idling: the first read takes longer
    // than the limit.
    *backups.archiver.slow_start.lock().unwrap() = Some(IDLE_LIMIT * 3 / 2);
    let state = &backups.home.state;
    let owner = AuthenticatedClient {
        access_client_id: backups.owner.access_client_id.parse().unwrap(),
        label: "phone".into(),
        user_id: Some("owner-1".into()),
    };
    let download_id = save_local_backup(state, &owner)
        .await
        .unwrap()
        .download_id
        .to_string();
    let busy = save_local_backup(state, &owner).await.err().unwrap();
    assert_eq!(busy.code, "backup_busy", "{busy:?}");

    // Read for longer than the limit in all, but never idle for it.
    let mut offset = 0;
    for _ in 0..3 {
        let piece = read_local_backup(state, &owner, &download_id, offset)
            .await
            .unwrap();
        assert!(!piece.done);
        offset += b64url_decode(&piece.data).unwrap().len() as u64;
        tokio::time::sleep(IDLE_LIMIT / 4).await;
    }

    tokio::time::sleep(IDLE_LIMIT * 2).await;
    let gone = read_local_backup(state, &owner, &download_id, offset)
        .await
        .err()
        .unwrap();
    assert_eq!(gone.code, "backup_download_not_found", "{gone:?}");
    assert!(save_local_backup(state, &owner).await.is_ok());
}

/// NEM-478: a restore nobody sends to for the idle limit is dropped before
/// the Archiver gets the whole file, and another restore can start.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_nobody_sends_to_is_abandoned_after_the_idle_limit() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups_idle_after_limit().await;
    let (file, _) = backups.save().await;
    let begin = json!({ "type": "beginRestore", "confirm": true });
    let started = backups.home.ask(&backups.owner, begin.clone()).await;
    let upload_id = body_of(started, "restoreUpload")["uploadId"].clone();
    let piece = |offset: usize, size: usize, last: bool| {
        json!({
            "type": "uploadRestorePiece",
            "uploadId": upload_id,
            "offset": offset,
            "data": b64url_encode(&file[offset..offset + size]),
            "last": last,
        })
    };
    let first = backups.home.ask(&backups.owner, piece(0, 100, false)).await;
    assert_eq!(first["received"], 100, "{first}");
    let busy = backups.home.ask(&backups.owner, begin.clone()).await;
    assert_eq!(code(&busy), "backup_busy", "{busy}");

    tokio::time::sleep(IDLE_LIMIT * 2).await;
    let gone = backups
        .home
        .ask(&backups.owner, piece(100, file.len() - 100, true))
        .await;
    assert_eq!(code(&gone), "restore_upload_not_found", "{gone}");
    assert!(backups.archiver.restored.lock().unwrap().is_empty());
    let again = backups.home.ask(&backups.owner, begin).await;
    assert_eq!(again["type"], "restoreUpload", "{again}");
}

/// NEM-483: a restore whose pieces wait on a slow Archiver for longer than
/// the idle limit goes on: waiting for the Archiver to take a piece is not
/// idling.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_waiting_on_a_slow_archiver_is_not_abandoned() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups_idle_after_limit().await;
    let (file, _) = backups.save().await;
    *backups.archiver.slow_read.lock().unwrap() = Some(IDLE_LIMIT * 3);
    let started = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "beginRestore", "confirm": true }),
        )
        .await;
    let upload_id = body_of(started, "restoreUpload")["uploadId"].clone();

    // More pieces than Core queues for the Archiver, so one waits for it.
    let size = file.len().div_ceil(16);
    let mut longest_wait = std::time::Duration::ZERO;
    let mut answer = Value::Null;
    for offset in (0..file.len()).step_by(size) {
        let end = (offset + size).min(file.len());
        let sent = std::time::Instant::now();
        answer = backups
            .home
            .ask(
                &backups.owner,
                json!({
                    "type": "uploadRestorePiece",
                    "uploadId": upload_id,
                    "offset": offset,
                    "data": b64url_encode(&file[offset..end]),
                    "last": end == file.len(),
                }),
            )
            .await;
        longest_wait = longest_wait.max(sent.elapsed());
        if end < file.len() {
            assert_eq!(answer["received"], end, "{answer}");
        }
    }

    assert!(longest_wait > IDLE_LIMIT, "{longest_wait:?}");
    assert_eq!(answer["state"], "started", "{answer}");
    assert_eq!(backups.archiver.restored.lock().unwrap().len(), 1);
}

/// A Controller fresh from the box: no Members, its Claim window open.
pub(super) async fn unclaimed() -> (Home, std::sync::Arc<FakeArchiver>) {
    let home = Home::new().await;
    claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap();
    with_archiver(home)
}

/// Restore a Home through pairing handshakes, with `key` sealed to the
/// Controller's signed start, the Owner having confirmed the Controller the
/// backup came from is retired.
async fn restore_home(home: &Home, archive: &[u8], key: Option<RestoreKeyPayload>) -> Value {
    restore_home_confirming(home, archive, key, true).await
}

async fn restore_home_confirming(
    home: &Home,
    archive: &[u8],
    key: Option<RestoreKeyPayload>,
    previous_controller_retired: bool,
) -> Value {
    let started = start(home).await;
    let mut begin = json!({
        "type": "beginHomeRestore",
        "runId": started.run_id,
        "previousControllerRetired": previous_controller_retired,
    });
    if let Some(key) = key {
        let sealed = seal_restore_key_with_ikm(&started.start(), &key, &[3u8; 32]).unwrap();
        begin["sealedKey"] = serde_json::to_value(sealed).unwrap();
    }
    let upload_reply = home.handshake(begin).await;
    if upload_reply["type"] != "restoreUpload" {
        return upload_reply;
    }
    let upload_id = upload_reply["uploadId"].clone();
    upload(archive, async |offset, data, last| {
        home.handshake(json!({
            "type": "uploadHomeRestorePiece",
            "uploadId": upload_id,
            "offset": offset,
            "data": b64url_encode(data),
            "last": last,
        }))
        .await
    })
    .await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restore_a_home_on_new_hardware_during_the_claim_window() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, archiver) = unclaimed().await;
    online(&home);
    let foreign = foreign_backup();

    let refused = restore_home(&home, &foreign.archive, None).await;
    assert_eq!(code(&refused), "backup_key_required", "{refused}");

    let started = restore_home(
        &home,
        &foreign.archive,
        Some(RestoreKeyPayload::BackupKey(foreign.key)),
    )
    .await;
    assert_eq!(started["state"], "started", "{started}");
    let started = restore_home(
        &home,
        &foreign.archive,
        Some(RestoreKeyPayload::RecoveryKey(
            foreign.recovery_key.to_display(),
        )),
    )
    .await;
    assert_eq!(started["state"], "started", "{started}");
    assert_eq!(archiver.restored.lock().unwrap().len(), 2);

    // The unclaimed Controller tells how the last restore went, to whoever
    // is on the Home network, until it has a Home.
    let outcome = home
        .handshake(json!({ "type": "getHomeRestoreOutcome" }))
        .await;
    assert_eq!(
        body_of(outcome, "restoreOutcome")["restore"]["state"],
        "restored"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restore_a_home_needs_an_open_claim_window_on_an_unclaimed_controller() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let foreign = foreign_backup();
    let key = || Some(RestoreKeyPayload::BackupKey(foreign.key));

    // Never opened.
    let (home, archiver) = with_archiver(Home::new().await);
    let refused = restore_home(&home, &foreign.archive, key()).await;
    assert_eq!(code(&refused), "claim_window_closed", "{refused}");

    // A claimed Home is restored by its Owners, with confirmation.
    let backups = backups().await;
    let refused = restore_home(&backups.home, &foreign.archive, key()).await;
    assert_eq!(code(&refused), "claim_window_closed", "{refused}");
    let outcome = backups
        .home
        .handshake(json!({ "type": "getHomeRestoreOutcome" }))
        .await;
    assert_eq!(code(&outcome), "home_claimed", "{outcome}");

    // Over the Relay, never.
    let over_relay = home
        .handshake_on(
            nemu_relay::handler::RequestPath::RELAY,
            json!({ "type": "beginHomeRestore", "runId": uuid::Uuid::nil() }),
        )
        .await;
    assert_eq!(code(&over_relay), "needs_local_link", "{over_relay}");
    assert!(archiver.restored.lock().unwrap().is_empty());
}

/// A Controller fresh from a Restore a Home has the restored Home, so it is
/// claimed, yet the Owner's client still reads how the restore went before
/// anyone signs in: the restored Core runs during the Archiver's health
/// gate, and a gate that fails brings the unclaimed Controller back. A Home
/// an Owner restored in place keeps its outcome to its Owners.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_controller_just_restored_by_restore_a_home_tells_how_it_went() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, archiver) = unclaimed().await;
    online(&home);
    let foreign = foreign_backup();
    let started = restore_home(
        &home,
        &foreign.archive,
        Some(RestoreKeyPayload::BackupKey(foreign.key)),
    )
    .await;
    assert_eq!(started["state"], "started", "{started}");
    let last = archiver.last.lock().unwrap().clone().unwrap();

    // The restored Core: the backup's Home, claimed, during the gate.
    let restored = backups().await;
    *restored.archiver.last.lock().unwrap() = Some(LastRestore {
        outcome: RestoreOutcome::Running { started_at: 1 },
        ..last.clone()
    });
    let outcome = restored
        .home
        .handshake(json!({ "type": "getHomeRestoreOutcome" }))
        .await;
    assert_eq!(
        body_of(outcome, "restoreOutcome")["restore"]["state"],
        "running"
    );
    let progress = restored
        .home
        .handshake(json!({ "type": "getHomeCloudRestoreProgress" }))
        .await;
    assert_eq!(
        body_of(progress, "cloudRestoreProgress")["progress"],
        Value::Null
    );
    *restored.archiver.last.lock().unwrap() = Some(last);
    let outcome = restored
        .home
        .handshake(json!({ "type": "getHomeRestoreOutcome" }))
        .await;
    assert_eq!(
        body_of(outcome, "restoreOutcome")["restore"]["state"],
        "restored"
    );

    // An Owner's restore in place.
    let (file, _) = restored.save().await;
    let started = restore_with(&restored, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    let outcome = restored
        .home
        .handshake(json!({ "type": "getHomeRestoreOutcome" }))
        .await;
    assert_eq!(code(&outcome), "home_claimed", "{outcome}");
    let progress = restored
        .home
        .handshake(json!({ "type": "getHomeCloudRestoreProgress" }))
        .await;
    assert_eq!(code(&progress), "home_claimed", "{progress}");
}

/// NEM-478: a Member's Access Client in the backup is accepted by the
/// restored Home, on a Local link and over the Relay, still as a Member:
/// the carry-over the restored Core applies takes away only what was
/// revoked. The Archiver's own tests show the database comes back whole.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_access_client_is_accepted_by_the_restored_home() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let tablet = pair(
        &backups.home,
        83,
        identity_body("member-1", "member@example.com"),
    )
    .await;
    let (file, _) = backups.save().await;
    // The Member's other device is revoked after the backup, so the
    // carry-over holds its tombstone.
    let revoked = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "revokeAccessClient", "accessClientId": tablet.access_client_id }),
        )
        .await;
    assert_eq!(revoked["ok"], true, "{revoked}");

    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    nemu_home::home_backups::keep_after_restore(&backups.home.state)
        .await
        .unwrap();

    let session = json!({ "type": "getSession" });
    let refused = backups.home.ask(&tablet, session.clone()).await;
    assert_eq!(refused["ok"], false, "{refused}");
    let local = backups.home.ask(&backups.member, session.clone()).await;
    assert_eq!(local["type"], "session", "{local}");
    assert_eq!(local["role"], "member", "{local}");
    let relayed = backups.home.ask_over_relay(&backups.member, session).await;
    assert_eq!(relayed["type"], "session", "{relayed}");
    let owners_only = backups
        .home
        .ask(&backups.member, json!({ "type": "listBackups" }))
        .await;
    assert_eq!(code(&owners_only), "owner_required", "{owners_only}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_revoked_after_the_backup_stays_revoked_after_the_restore() {
    use diesel::prelude::*;
    use nemu_db::models::AccessClient;
    use nemu_db::schema::access_clients;

    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    let member_id = uuid::Uuid::parse_str(&backups.member.access_client_id).unwrap();
    let conn = backups.home.state.db.get().await.unwrap();
    let as_backed_up: AccessClient = conn
        .interact(move |conn| {
            access_clients::table
                .find(member_id)
                .select(AccessClient::as_select())
                .first(conn)
        })
        .await
        .unwrap()
        .unwrap();
    let revoked = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "revokeAccessClient", "accessClientId": backups.member.access_client_id }),
        )
        .await;
    assert_eq!(revoked["ok"], true, "{revoked}");

    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");

    // The restored database is the backup's: the Access Client is back and
    // the tombstone made after the backup is gone.
    conn.interact(move |conn| {
        super::fixture::clear_tombstones(conn)?;
        diesel::insert_into(access_clients::table)
            .values((
                access_clients::id.eq(as_backed_up.id),
                access_clients::member_id.eq(as_backed_up.member_id),
                access_clients::label.eq(as_backed_up.label),
                access_clients::signing_key.eq(as_backed_up.signing_key),
                access_clients::encryption_key.eq(as_backed_up.encryption_key),
            ))
            .execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    let session = json!({ "type": "getSession" });
    let back = backups.home.ask(&backups.member, session.clone()).await;
    assert_eq!(
        back["type"], "session",
        "the backup's Access Client: {back}"
    );

    // The restored Core starts by taking the replaced Home's tombstones.
    nemu_home::home_backups::keep_after_restore(&backups.home.state)
        .await
        .unwrap();
    let refused = backups.home.ask(&backups.member, session).await;
    assert_eq!(refused["ok"], false, "{refused}");
}

// ---- NEM-147: a restored Home moves to a new identity epoch ----

/// The restored Core starting: it takes what the Home it replaced handed
/// over before it serves anyone.
async fn restored_core_starts(backups: &Backups) {
    nemu_home::home_backups::keep_after_restore(&backups.home.state)
        .await
        .unwrap();
}

/// The epoch the Home's signed `retired_epoch` refusal names for a request
/// addressed to `epoch`, or `None` when the request was answered.
async fn epoch_named_to(backups: &Backups, client: &Client, epoch: u64) -> Option<u64> {
    let reply = backups
        .home
        .ask_at_epoch(epoch, client, json!({ "type": "getSession" }))
        .await;
    if reply["type"] == "session" {
        return None;
    }
    assert_eq!(code(&reply), "retired_epoch", "{reply}");
    Some(reply["error"]["details"]["identityEpoch"].as_u64().unwrap())
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restored_home_raises_its_identity_epoch_once_and_access_clients_follow() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");

    restored_core_starts(&backups).await;

    // Envelopes addressed to the old epoch get the signed refusal naming
    // the new one; the same Access Clients, re-addressed, are answered
    // without pairing again.
    assert_eq!(epoch_named_to(&backups, &backups.owner, 1).await, Some(2));
    assert_eq!(epoch_named_to(&backups, &backups.owner, 2).await, None);
    assert_eq!(epoch_named_to(&backups, &backups.member, 2).await, None);

    // Core starting again after the same restore raises nothing.
    restored_core_starts(&backups).await;
    assert_eq!(epoch_named_to(&backups, &backups.owner, 2).await, None);

    // Every Membership routing projection is republished under the new
    // epoch, which is how Convex learns of it.
    let convex = super::routing_tests::FakeConvex::for_home(&backups.home);
    super::routing_tests::drain(&backups.home, &convex).await;
    for client in [&backups.owner, &backups.member] {
        assert_eq!(
            convex.latest(&client.membership_id).unwrap().identity_epoch,
            2
        );
    }
}

/// The restored database holds the epoch the backup was taken at.
async fn restored_database_at_epoch(backups: &Backups, epoch: u64) {
    nemu_home::identity::write_setting(
        &backups.home.state.db,
        nemu_relay::handler::IDENTITY_EPOCH_SETTING,
        &epoch.to_string(),
    )
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_new_epoch_is_past_both_the_backup_and_the_home_it_replaced() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;

    // A Home already at epoch 3 restores a backup taken at epoch 1.
    restored_database_at_epoch(&backups, 3).await;
    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    restored_database_at_epoch(&backups, 1).await;
    restored_core_starts(&backups).await;
    assert_eq!(epoch_named_to(&backups, &backups.owner, 3).await, Some(4));

    // A backup taken at epoch 6 restored over that Home.
    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    restored_database_at_epoch(&backups, 6).await;
    restored_core_starts(&backups).await;
    assert_eq!(epoch_named_to(&backups, &backups.owner, 6).await, Some(7));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_that_brought_the_old_home_back_keeps_its_epoch() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    // The restored Home failed its health gate and the Archiver brought the
    // replaced one back.
    if let Some(last) = backups.archiver.last.lock().unwrap().as_mut() {
        last.outcome = RestoreOutcome::Failed {
            started_at: 1,
            finished_at: 2,
            code: "restore_rolled_back".into(),
            message: "the restored Home did not pass its health gate".into(),
            platform_version: None,
        };
    }

    restored_core_starts(&backups).await;

    assert_eq!(epoch_named_to(&backups, &backups.owner, 1).await, None);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restoring_another_controllers_backup_needs_the_owner_to_confirm_it_is_retired() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    online(&backups.home);
    let foreign = foreign_backup();
    let key = json!({ "backupKey": b64url_encode(&foreign.key) });

    // The backup names another Controller, which would answer for the same
    // Home if it ran on.
    let refused = restore_with(&backups, &foreign.archive, key.clone()).await;
    assert_eq!(
        code(&refused),
        "retirement_confirmation_required",
        "{refused}"
    );
    assert!(backups.archiver.restored.lock().unwrap().is_empty());

    let started = restore_with(&backups, &foreign.archive, retired(key)).await;
    assert_eq!(started["state"], "started", "{started}");

    // Restore a Home on new hardware is always another Controller's backup.
    let (home, archiver) = unclaimed().await;
    let refused = restore_home_confirming(
        &home,
        &foreign.archive,
        Some(RestoreKeyPayload::BackupKey(foreign.key)),
        false,
    )
    .await;
    assert_eq!(
        code(&refused),
        "retirement_confirmation_required",
        "{refused}"
    );
    assert!(archiver.restored.lock().unwrap().is_empty());
}

type Pending<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Convex, as a restore asks it which identity epoch a Controller runs at.
/// `None` is a Convex that can't be reached.
pub(super) struct EpochsOnConvex(Option<std::collections::HashMap<String, u64>>);

impl EpochsOnConvex {
    pub(super) fn knowing(epochs: &[(&str, u64)]) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self(Some(
            epochs
                .iter()
                .map(|(id, epoch)| (id.to_string(), *epoch))
                .collect(),
        )))
    }

    fn unreachable() -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self(None))
    }
}

/// Links `home` to a Convex that knows of no other Controller's epoch.
fn online(home: &Home) {
    home.state.cloud_backups.keep(EpochsOnConvex::knowing(&[]));
}

fn unreachable_cloud() -> CloudError {
    CloudError::Unavailable("offline".into())
}

impl CloudBackupLink for EpochsOnConvex {
    fn set_opt_in(&self, _: bool) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn status(&self) -> Pending<'_, Result<CloudStatus, CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn upload_url(&self) -> Pending<'_, Result<String, CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn record(&self, _: RecordedUpload) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn delete_older_generations(&self, _: u32) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn download<'a>(&'a self, _: &'a str) -> Pending<'a, Result<Download, CloudError>> {
        Box::pin(async { Err(unreachable_cloud()) })
    }
    fn identity_epoch<'a>(
        &'a self,
        controller_id: &'a str,
    ) -> Pending<'a, Result<Option<u64>, CloudError>> {
        Box::pin(async move {
            let epochs = self.0.as_ref().ok_or_else(unreachable_cloud)?;
            Ok(epochs.get(controller_id).copied())
        })
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_older_than_the_retired_homes_last_restore_still_moves_past_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let foreign = foreign_backup();
    // The Controller the backup came from was restored in place since: it
    // runs at epoch 5, the backup and this hardware at 1.
    backups
        .home
        .state
        .cloud_backups
        .keep(EpochsOnConvex::knowing(&[(&foreign_controller_id(), 5)]));
    let key = json!({ "backupKey": b64url_encode(&foreign.key) });

    let started = restore_with(&backups, &foreign.archive, retired(key)).await;
    assert_eq!(started["state"], "started", "{started}");
    restored_database_at_epoch(&backups, 1).await;
    restored_core_starts(&backups).await;

    assert_eq!(epoch_named_to(&backups, &backups.owner, 1).await, Some(6));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn another_controllers_backup_is_refused_while_convex_cant_say_its_epoch() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let foreign = foreign_backup();
    let key = || Some(RestoreKeyPayload::BackupKey(foreign.key));

    // No link to Convex at all.
    let (home, archiver) = unclaimed().await;
    let refused = restore_home(&home, &foreign.archive, key()).await;
    assert_eq!(code(&refused), "retired_epoch_unknown", "{refused}");

    // Convex can't be reached.
    home.state.cloud_backups.keep(EpochsOnConvex::unreachable());
    let refused = restore_home(&home, &foreign.archive, key()).await;
    assert_eq!(code(&refused), "retired_epoch_unknown", "{refused}");
    assert!(archiver.restored.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restored_home_goes_live_on_convex_only_once_its_restore_is_kept() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (file, _) = backups.save().await;
    let started = restore_with(&backups, &file, json!({})).await;
    assert_eq!(started["state"], "started", "{started}");
    let restored = backups.archiver.last.lock().unwrap().clone().unwrap();
    // The restored Core runs during the Archiver's health gate, and the
    // Archiver may still bring the replaced Home back.
    *backups.archiver.last.lock().unwrap() = Some(LastRestore {
        outcome: RestoreOutcome::Running { started_at: 1 },
        ..restored.clone()
    });

    let state = backups.home.state.clone();
    let live = tokio::spawn(async move {
        nemu_home::home_backups::until_restore_commits(&state).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!live.is_finished(), "not live while the restore runs");

    *backups.archiver.last.lock().unwrap() = Some(restored);
    tokio::time::timeout(std::time::Duration::from_secs(10), live)
        .await
        .expect("live once the restore is kept")
        .unwrap();

    // Any other start goes live at once.
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        nemu_home::home_backups::until_restore_commits(&backups.home.state),
    )
    .await
    .unwrap();
}

/// S7: Core takes no more of a restore than a backup can be, and refuses it
/// while it streams, before the Archiver stages it.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restore_larger_than_any_backup_is_refused_while_it_streams() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Backups {
        mut home,
        owner,
        member,
        archiver,
    } = backups().await;
    home.state.home_backups = std::sync::Arc::new(
        nemu_home::home_backups::HomeBackups::default().with_restore_cap(UPLOAD_PIECE as u64),
    );
    let backups = Backups {
        home: home.rebuilt(),
        owner,
        member,
        archiver,
    };
    let (file, _) = backups.save().await;
    assert!(file.len() > UPLOAD_PIECE + 5);

    let refused = upload_restore(&backups, &file, || {}).await;

    assert_eq!(code(&refused), "backup_too_large", "{refused}");
    assert!(backups.archiver.restored.lock().unwrap().is_empty());
}

/// S5: an archive this Controller holds the key for, but which it didn't
/// sign, is refused. Anyone can encrypt to the Backup public key a header
/// names; only the Controller can sign with its identity key.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_this_controller_did_not_sign_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let (private, generation) = owner_backup_key(&backups).await;
    let header = |identity_key| BackupKeyHeader {
        controller_id: CONTROLLER_ID.into(),
        identity_key,
        generation,
        public_key: hpke::public_key(&private),
        recovery_wrap: None,
    };
    let forger = ed25519_dalek::SigningKey::from_bytes(&[66; 32])
        .verifying_key()
        .to_bytes();
    // Naming the forger's own identity key, or this Controller's while the
    // forger signs.
    for identity_key in [forger, own_identity_key(&backups.home)] {
        let forged = forged_archive(&header(identity_key));

        let refused = restore_with(&backups, &forged, json!({})).await;

        assert_eq!(code(&refused), "backup_damaged", "{refused}");
        assert!(backups.archiver.restored.lock().unwrap().is_empty());
    }
}

/// S5: another Controller's backup must name the identity key its
/// Controller ID derives from.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn another_controllers_backup_must_name_the_key_its_id_derives_from() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backups = backups().await;
    let foreign = foreign_backup();
    let (header, _) = archiver::archive::read_header(&mut foreign.archive.as_slice()).unwrap();
    let forger_secret = [66; 32];
    let forger = ed25519_dalek::SigningKey::from_bytes(&forger_secret)
        .verifying_key()
        .to_bytes();
    let forged = archive_for(
        &BackupKeyHeader {
            controller_id: header.controller_id,
            identity_key: forger,
            generation: 4,
            public_key: hpke::public_key(&foreign.key),
            recovery_wrap: None,
        },
        HOME_BYTES,
        &mut archiver::archive::signer(&forger_secret),
    );

    let refused = restore_with(
        &backups,
        &forged,
        retired(json!({ "backupKey": b64url_encode(&foreign.key) })),
    )
    .await;

    assert_eq!(code(&refused), "backup_damaged", "{refused}");
    assert!(backups.archiver.restored.lock().unwrap().is_empty());
}

fn own_identity_key(home: &Home) -> [u8; 32] {
    home.state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes()
}

/// The identity secret of the Controller [`foreign_backup`]s come from.
const FOREIGN_IDENTITY: [u8; 32] = [55; 32];

/// The ID of the Controller [`foreign_backup`]s come from.
pub(super) fn foreign_controller_id() -> String {
    nemu_home::crypto::derive_controller_id(
        &ed25519_dalek::SigningKey::from_bytes(&FOREIGN_IDENTITY)
            .verifying_key()
            .to_bytes(),
    )
}
