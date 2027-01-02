use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::{DateTime, NaiveDate, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use diesel::prelude::*;
use serde::Serialize;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use crate::archiver_control::{ArchiverError, BackupDestination, take_backup};
use crate::backup_key::SuppliedBackupKey;
use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::db::schema::cloud_backup_schedule as schedule;
use crate::db_conn::query;
use crate::error::{Error, ErrorKind, Result};
use crate::home_backups::{self, BACKUP_CAP, RestoreConfirmation, RestoreKey, RestoreProgress};
use crate::members::require_owner;
use crate::state::Home;

pub const BANNER_NIGHTS: u32 = 3;
pub const RETRY_AFTER: chrono::Duration = chrono::Duration::hours(1);
pub const STORAGE_RETRY_AFTER: chrono::Duration = chrono::Duration::hours(24);
pub const DEFAULT_BACKUP_MINUTE: u32 = 3 * 60 + 30;
const CHECK_INTERVAL: Duration = Duration::from_secs(60);

type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub type Download = mpsc::Receiver<std::result::Result<Vec<u8>, String>>;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CloudError {
    #[error("no Owner of this Home is on Nemu Cloud or Nemu Cloud Plus")]
    NotEntitled,
    #[error("Cloud backup is off for this Home in the cloud")]
    NotOptedIn,
    #[error("the backup is over this Home's Cloud backup storage")]
    StorageLimit,
    #[error("Convex refused: {0}")]
    Refused(String),
    #[error("{0}")]
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub opted_in: bool,
    pub plan: String,
    pub retention: u32,
    pub backups: u32,
    pub lapsed_at: Option<i64>,
    pub delete_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadGrant {
    pub upload_url: String,
    pub remaining_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedUpload {
    pub storage_id: String,
    pub sha256: String,
    pub created_at: i64,
    pub bytes: u64,
    pub platform_version: String,
    pub key_generation: u32,
}

pub trait CloudBackupLink: Send + Sync {
    fn set_opt_in(&self, on: bool) -> Pending<'_, std::result::Result<(), CloudError>>;
    fn status(&self) -> Pending<'_, std::result::Result<CloudStatus, CloudError>>;
    fn upload_url(
        &self,
        generation: u32,
    ) -> Pending<'_, std::result::Result<UploadGrant, CloudError>>;
    fn record(&self, upload: RecordedUpload) -> Pending<'_, std::result::Result<(), CloudError>>;
    fn delete_older_generations(
        &self,
        generation: u32,
    ) -> Pending<'_, std::result::Result<(), CloudError>>;
    fn download<'a>(
        &'a self,
        url: &'a str,
    ) -> Pending<'a, std::result::Result<Download, CloudError>>;
    fn identity_epoch<'a>(
        &'a self,
        controller_id: &'a str,
    ) -> Pending<'a, std::result::Result<Option<u64>, CloudError>>;
}

#[derive(Default)]
pub struct CloudBackups {
    link: OnceLock<Arc<dyn CloudBackupLink>>,
    running: Arc<Mutex<()>>,
    restore: std::sync::Mutex<Option<CloudRestoreProgress>>,
}

impl std::fmt::Debug for CloudBackups {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CloudBackups").finish_non_exhaustive()
    }
}

impl CloudBackups {
    pub fn keep(&self, link: Arc<dyn CloudBackupLink>) {
        if self.link.set(link).is_err() {
            tracing::warn!("the Cloud backup link was already handed over");
        }
    }

    pub(crate) fn link(&self) -> std::result::Result<&Arc<dyn CloudBackupLink>, CloudError> {
        self.link
            .get()
            .ok_or_else(|| CloudError::Unavailable("this Controller has no link to Convex".into()))
    }

    fn running(&self) -> bool {
        self.running.try_lock().is_err()
    }

    pub(crate) fn restoring(&self) -> bool {
        matches!(
            *self.restore.lock().expect("cloud restore lock"),
            Some(CloudRestoreProgress::Downloading { .. })
        )
    }
}

#[derive(Debug, Clone, Queryable)]
struct ScheduleRow {
    enabled: bool,
    backup_minute: i32,
    last_status: Option<String>,
    last_status_code: Option<String>,
    last_status_reason: Option<String>,
    last_status_at: Option<DateTime<Utc>>,
    last_success_at: Option<DateTime<Utc>>,
    nights_without_success: i32,
    last_night: Option<NaiveDate>,
    retry_at: Option<DateTime<Utc>>,
    cleaned_generation: Option<i32>,
    rotation_retry_at: Option<DateTime<Utc>>,
}

impl ScheduleRow {
    fn owes_rotation_backup(&self, current: Option<u32>) -> bool {
        let cleaned = self
            .cleaned_generation
            .and_then(|generation| u32::try_from(generation).ok());
        self.enabled
            && matches!((cleaned, current), (Some(cleaned), Some(current)) if current > cleaned)
    }
}

async fn load(home: &Home) -> Result<ScheduleRow> {
    query(home, |conn| {
        let select = || {
            schedule::table.select((
                schedule::enabled,
                schedule::backup_minute,
                schedule::last_status,
                schedule::last_status_code,
                schedule::last_status_reason,
                schedule::last_status_at,
                schedule::last_success_at,
                schedule::nights_without_success,
                schedule::last_night,
                schedule::retry_at,
                schedule::cleaned_generation,
                schedule::rotation_retry_at,
            ))
        };
        if let Some(row) = select().first::<ScheduleRow>(conn).optional()? {
            return Ok(row);
        }
        diesel::insert_into(schedule::table)
            .values(schedule::id.eq(true))
            .on_conflict_do_nothing()
            .execute(conn)?;
        select().first::<ScheduleRow>(conn)
    })
    .await
}

fn local_time(minute: i32) -> NaiveTime {
    let minute = u32::try_from(minute).unwrap_or(DEFAULT_BACKUP_MINUTE) % (24 * 60);
    NaiveTime::from_hms_opt(minute / 60, minute % 60, 0).unwrap_or_default()
}

fn format_time(minute: i32) -> String {
    local_time(minute).format("%H:%M").to_string()
}

async fn timezone(home: &Home, now: DateTime<Utc>) -> Result<(Tz, Option<String>)> {
    let set = crate::home_timezone::read_at(&home.db, now).await?.timezone;
    let tz = set
        .as_deref()
        .and_then(|name| name.parse::<Tz>().ok())
        .unwrap_or(Tz::UTC);
    Ok((tz, set))
}

fn at_local(tz: Tz, date: NaiveDate, time: NaiveTime) -> Option<DateTime<Utc>> {
    let naive = date.and_time(time);
    tz.from_local_datetime(&naive)
        .earliest()
        .or_else(|| {
            tz.from_local_datetime(&(naive + chrono::Duration::hours(1)))
                .earliest()
        })
        .map(|at| at.with_timezone(&Utc))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastBackup {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBackupStatus {
    pub enabled: bool,
    pub backup_time: String,
    pub timezone: Option<String>,
    pub next_backup_at: Option<DateTime<Utc>>,
    pub running: bool,
    pub last_backup: Option<LastBackup>,
    pub last_success_at: Option<DateTime<Utc>>,
    pub nights_without_success: u32,
    pub banner: bool,
    pub cloud: Option<CloudStatus>,
}

pub async fn status(home: &Home, auth: &AuthenticatedClient) -> Result<CloudBackupStatus> {
    require_owner(auth)?;
    home.cache
        .get_or_load(&CacheKey::cloud_backup_status(), || {
            status_at(home, Utc::now())
        })
        .await
}

async fn forget_status(home: &Home) {
    home.cache.forget(CacheKey::cloud_backup_status()).await;
}

pub async fn status_at(home: &Home, now: DateTime<Utc>) -> Result<CloudBackupStatus> {
    let row = load(home).await?;
    let (tz, timezone) = timezone(home, now).await?;
    let cloud = match home.cloud_backups.link() {
        Ok(link) => link.status().await.ok(),
        Err(_) => None,
    };
    let nights = u32::try_from(row.nights_without_success).unwrap_or(0);
    let next_backup_at = row.enabled.then(|| next_run(&row, tz, now)).flatten();
    Ok(CloudBackupStatus {
        enabled: row.enabled,
        backup_time: format_time(row.backup_minute),
        timezone,
        next_backup_at,
        running: home.cloud_backups.running(),
        last_backup: row.last_status.map(|state| LastBackup {
            state,
            code: row.last_status_code,
            reason: row.last_status_reason,
            at: row.last_status_at.unwrap_or(now),
        }),
        last_success_at: row.last_success_at,
        nights_without_success: nights,
        banner: row.enabled && nights >= BANNER_NIGHTS,
        cloud,
    })
}

fn next_run(row: &ScheduleRow, tz: Tz, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if let Some(retry_at) = row.retry_at {
        return Some(retry_at);
    }
    let today = now.with_timezone(&tz).date_naive();
    let time = local_time(row.backup_minute);
    let tonight = at_local(tz, today, time)?;
    if row.last_night != Some(today) {
        return Some(tonight.max(now));
    }
    at_local(tz, today.succ_opt()?, time)
}

const STORAGE_LIMIT: &str = "storage_limit";
const STORAGE_LIMIT_REASON: &str =
    "It's over this Home's Cloud backup storage. Save a local backup instead.";

fn cloud_error(error: &CloudError) -> Error {
    match error {
        CloudError::NotEntitled => Error::forbidden(
            "cloud_backup_not_entitled",
            "Cloud backup needs an Owner of this Home on Nemu Cloud or Nemu Cloud Plus.",
        ),
        CloudError::NotOptedIn => Error::conflict(
            "cloud_backup_off",
            "Cloud backup is off for this Home. Switch it on first.",
        ),
        CloudError::StorageLimit => Error::conflict(STORAGE_LIMIT, STORAGE_LIMIT_REASON),
        CloudError::Refused(code) => Error::new(
            ErrorKind::ServiceUnavailable,
            "cloud_backup_refused",
            format!("Convex refused: {code}"),
        ),
        CloudError::Unavailable(message) => Error::service_unavailable(
            "cloud_unavailable",
            format!("Convex couldn't be reached: {message}"),
        ),
    }
}

pub async fn set_enabled(
    home: &Home,
    auth: &AuthenticatedClient,
    on: bool,
) -> Result<CloudBackupStatus> {
    require_owner(auth)?;
    let link = home.cloud_backups.link().map_err(|e| cloud_error(&e))?;
    link.set_opt_in(on).await.map_err(|e| cloud_error(&e))?;
    load(home).await?;
    query(home, move |conn| {
        let row = diesel::update(schedule::table);
        if on {
            row.set(schedule::enabled.eq(true)).execute(conn)
        } else {
            row.set((
                schedule::enabled.eq(false),
                schedule::retry_at.eq(None::<DateTime<Utc>>),
                schedule::nights_without_success.eq(0),
                schedule::cleaned_generation.eq(None::<i32>),
                schedule::rotation_retry_at.eq(None::<DateTime<Utc>>),
            ))
            .execute(conn)
        }
    })
    .await?;
    forget_status(home).await;
    status_at(home, Utc::now()).await
}

pub async fn set_time(
    home: &Home,
    auth: &AuthenticatedClient,
    time: &str,
) -> Result<CloudBackupStatus> {
    require_owner(auth)?;
    let parsed = NaiveTime::parse_from_str(time, "%H:%M").map_err(|_| {
        Error::bad_request(
            "invalid_backup_time",
            "The backup time is HH:MM, 00:00 to 23:59.",
        )
    })?;
    let minute =
        i32::try_from(chrono::Timelike::hour(&parsed) * 60 + chrono::Timelike::minute(&parsed))
            .unwrap_or(0);
    load(home).await?;
    query(home, move |conn| {
        diesel::update(schedule::table)
            .set(schedule::backup_minute.eq(minute))
            .execute(conn)
    })
    .await?;
    forget_status(home).await;
    status_at(home, Utc::now()).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Occasion {
    Nightly,
    Retry,
    OnDemand,
    Rotation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Attempt {
    Succeeded,
    Failed { code: String, reason: String },
    Skipped { code: String, reason: String },
}

impl Attempt {
    fn over_storage_limit(&self) -> bool {
        matches!(self, Self::Failed { code, .. } if code == STORAGE_LIMIT)
    }
}

fn failed(code: &str, reason: impl Into<String>) -> Attempt {
    Attempt::Failed {
        code: code.into(),
        reason: reason.into(),
    }
}

fn from_cloud(error: CloudError) -> Attempt {
    match error {
        CloudError::NotEntitled => Attempt::Skipped {
            code: "cloud_backup_not_entitled".into(),
            reason: "No Owner of this Home is on Nemu Cloud or Nemu Cloud Plus.".into(),
        },
        CloudError::NotOptedIn => Attempt::Skipped {
            code: "cloud_backup_off".into(),
            reason: "Cloud backup is off for this Home in the cloud.".into(),
        },
        CloudError::StorageLimit => failed(STORAGE_LIMIT, STORAGE_LIMIT_REASON),
        CloudError::Refused(code) => {
            failed("cloud_backup_refused", format!("Convex refused: {code}"))
        }
        CloudError::Unavailable(message) => failed(
            "cloud_unavailable",
            format!("Convex couldn't be reached: {message}"),
        ),
    }
}

fn from_archiver(error: &ArchiverError) -> Attempt {
    match error {
        ArchiverError::UpdateRunning => Attempt::Skipped {
            code: error.code().into(),
            reason: "An Update was running.".into(),
        },
        ArchiverError::OsUpdateRunning => Attempt::Skipped {
            code: error.code().into(),
            reason: "An OS update was running.".into(),
        },
        ArchiverError::TooLarge => failed(
            error.code(),
            "The backup is larger than 4 GiB. Lower the History budget, or save a local backup instead.",
        ),
        other => {
            let reported = home_backups::archiver_error(other);
            failed(other.code(), reported.message)
        }
    }
}

async fn take(home: &Home) -> Attempt {
    let link = match home.cloud_backups.link() {
        Ok(link) => Arc::clone(link),
        Err(error) => return from_cloud(error),
    };
    if let Err(error) = crate::backup_key::ensure(home).await {
        return failed("backup_failed", error);
    }
    let key = match crate::backup_key::header_for_new_backup(home).await {
        Ok(Some(key)) => key,
        Ok(None) => return failed("home_unclaimed", "This Home has no Owner yet."),
        Err(error) => return failed("backup_failed", error),
    };
    let UploadGrant {
        upload_url: url,
        remaining_bytes: max_bytes,
    } = match link.upload_url(key.generation).await {
        Ok(grant) => grant,
        Err(error) => return from_cloud(error),
    };
    let summary = match take_backup(
        home,
        key,
        BackupDestination::Upload { url, max_bytes },
        Box::new(|_: &[u8]| Ok(())),
    )
    .await
    {
        Ok(summary) => summary,
        Err(ArchiverError::TooLarge) if max_bytes.is_some_and(|max| max < BACKUP_CAP) => {
            return from_cloud(CloudError::StorageLimit);
        }
        Err(error) => return from_archiver(&error),
    };
    let Some(upload) = summary.upload else {
        return failed(
            "backup_failed",
            "The upload's answer didn't say where it was stored or what was sent.",
        );
    };
    let recorded = RecordedUpload {
        storage_id: upload.storage_id,
        sha256: upload.sha256,
        created_at: i64::try_from(summary.created_at)
            .unwrap_or(0)
            .saturating_mul(1000),
        bytes: summary.bytes,
        platform_version: summary.platform_version,
        key_generation: summary.key_generation,
    };
    if let Err(error) = link.record(recorded).await {
        return from_cloud(error);
    }
    if let Err(error) = link.delete_older_generations(summary.key_generation).await {
        tracing::warn!(%error, "Cloud backups under older Backup keys weren't deleted yet");
        return Attempt::Succeeded;
    }
    if let Err(error) = keep_cleaned(home, summary.key_generation).await {
        tracing::warn!(error = %error.message, "the deleted Backup key generations weren't kept");
    }
    Attempt::Succeeded
}

async fn keep_cleaned(home: &Home, generation: u32) -> Result<()> {
    let generation = i32::try_from(generation).unwrap_or(i32::MAX);
    load(home).await?;
    query(home, move |conn| {
        diesel::update(schedule::table)
            .filter(
                schedule::cleaned_generation
                    .is_null()
                    .or(schedule::cleaned_generation.lt(generation)),
            )
            .set(schedule::cleaned_generation.eq(generation))
            .execute(conn)
    })
    .await
    .map(|_| ())
}

async fn attempt(home: &Home, occasion: Occasion, now: DateTime<Utc>) -> Result<Attempt> {
    let Ok(running) = home.cloud_backups.running.try_lock() else {
        return Err(archiver_busy());
    };
    forget_status(home).await;
    let outcome = take(home).await;
    let recorded = record(home, occasion, &outcome, now).await;
    drop(running);
    forget_status(home).await;
    recorded.map(|()| outcome)
}

fn archiver_busy() -> Error {
    home_backups::archiver_error(&ArchiverError::Busy)
}

async fn record(
    home: &Home,
    occasion: Occasion,
    outcome: &Attempt,
    now: DateTime<Utc>,
) -> Result<()> {
    load(home).await?;
    let (state, code, reason) = match outcome {
        Attempt::Succeeded => ("succeeded", None, None),
        Attempt::Failed { code, reason } => ("failed", Some(code.clone()), Some(reason.clone())),
        Attempt::Skipped { code, reason } => ("skipped", Some(code.clone()), Some(reason.clone())),
    };
    let succeeded = matches!(outcome, Attempt::Succeeded);
    let retried = occasion == Occasion::Nightly
        && matches!(outcome, Attempt::Failed { .. })
        && !outcome.over_storage_limit();
    let retry_at = retried.then(|| now + RETRY_AFTER);
    let night_lost = !succeeded
        && match occasion {
            Occasion::Nightly => !retried,
            Occasion::Retry => true,
            Occasion::OnDemand | Occasion::Rotation => false,
        };
    query(home, move |conn| {
        conn.transaction(|conn| {
            diesel::update(schedule::table)
                .set((
                    schedule::last_status.eq(state),
                    schedule::last_status_code.eq(code),
                    schedule::last_status_reason.eq(reason),
                    schedule::last_status_at.eq(now),
                ))
                .execute(conn)?;
            if succeeded {
                diesel::update(schedule::table)
                    .set((
                        schedule::last_success_at.eq(now),
                        schedule::nights_without_success.eq(0),
                        schedule::retry_at.eq(None::<DateTime<Utc>>),
                    ))
                    .execute(conn)?;
            }
            if matches!(occasion, Occasion::Nightly | Occasion::Retry) {
                diesel::update(schedule::table)
                    .set(schedule::retry_at.eq(retry_at))
                    .execute(conn)?;
            }
            if night_lost {
                diesel::update(schedule::table)
                    .set(schedule::nights_without_success.eq(schedule::nights_without_success + 1))
                    .execute(conn)?;
            }
            Ok(())
        })
    })
    .await
}

pub async fn run_due(home: &Home, now: DateTime<Utc>) -> Result<Option<Attempt>> {
    if home.system.controller_replaced() {
        return Ok(None);
    }
    let row = load(home).await?;
    if !row.enabled || home.cloud_backups.running() {
        return Ok(None);
    }
    if let Some(outcome) = run_owed_rotation(home, &row, now).await? {
        return Ok(Some(outcome));
    }
    if row.retry_at.is_some_and(|retry_at| retry_at <= now) {
        return attempt(home, Occasion::Retry, now).await.map(Some);
    }
    let (tz, _) = timezone(home, now).await?;
    let local = now.with_timezone(&tz);
    let today = local.date_naive();
    if row.last_night == Some(today) || local.time() < local_time(row.backup_minute) {
        return Ok(None);
    }
    query(home, move |conn| {
        diesel::update(schedule::table)
            .set(schedule::last_night.eq(today))
            .execute(conn)
    })
    .await?;
    attempt(home, Occasion::Nightly, now).await.map(Some)
}

pub async fn back_up_now(home: &Home, auth: &AuthenticatedClient) -> Result<CloudBackupStatus> {
    require_owner(auth)?;
    let row = load(home).await?;
    if !row.enabled {
        return Err(cloud_error(&CloudError::NotOptedIn));
    }
    let running = Arc::clone(&home.cloud_backups.running)
        .try_lock_owned()
        .map_err(|_| archiver_busy())?;
    let job_home = home.clone();
    let (started, on_started) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let _ = started.send(());
        let outcome = take(&job_home).await;
        if let Err(error) = record(&job_home, Occasion::OnDemand, &outcome, Utc::now()).await {
            tracing::warn!(error = %error.message, "the Cloud backup's outcome wasn't kept");
        }
        drop(running);
        forget_status(&job_home).await;
    });
    let _ = on_started.await;
    forget_status(home).await;
    status_at(home, Utc::now()).await
}

async fn run_owed_rotation(
    home: &Home,
    row: &ScheduleRow,
    now: DateTime<Utc>,
) -> Result<Option<Attempt>> {
    let current = crate::backup_key::current_generation(&home.db)
        .await
        .map_err(Error::internal)?;
    if !row.owes_rotation_backup(current) || row.rotation_retry_at.is_some_and(|at| at > now) {
        return Ok(None);
    }
    let outcome = attempt(home, Occasion::Rotation, now).await?;
    let still_owed = load(home).await?.owes_rotation_backup(current);
    let wait = if outcome.over_storage_limit() {
        STORAGE_RETRY_AFTER
    } else {
        RETRY_AFTER
    };
    let retry_at = still_owed.then(|| now + wait);
    query(home, move |conn| {
        diesel::update(schedule::table)
            .set(schedule::rotation_retry_at.eq(retry_at))
            .execute(conn)
    })
    .await?;
    Ok(Some(outcome))
}

pub fn spawn(home: Home) {
    tokio::spawn(async move {
        crate::home_backups::until_restore_commits(&home).await;
        spawn_rotation_watch(home.clone());
        loop {
            if let Err(error) = run_due(&home, Utc::now()).await {
                tracing::warn!(error = %error.message, "the nightly Cloud backup didn't run");
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

pub fn spawn_rotation_watch(home: Home) {
    tokio::spawn(async move {
        let mut generations = home.backup_keys.subscribe();
        generations.borrow_and_update();
        while generations.changed().await.is_ok() {
            generations.borrow_and_update();
            let owed = async {
                let row = load(&home).await?;
                if home.cloud_backups.running() || home.system.controller_replaced() {
                    return Ok(None);
                }
                run_owed_rotation(&home, &row, Utc::now()).await
            };
            if let Err(error) = owed.await {
                tracing::warn!(error = %error.message, "the rotation's Cloud backup didn't run");
            }
        }
    });
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum CloudRestoreProgress {
    Downloading { received: u64 },
    Failed { code: String, message: String },
}

pub async fn restore_cloud_backup(
    home: &Home,
    auth: &AuthenticatedClient,
    confirmation: RestoreConfirmation,
    download_url: &str,
    key: RestoreKey,
) -> Result<CloudRestoreProgress> {
    require_owner(auth)?;
    if !confirmation.confirm {
        return Err(Error::bad_request(
            "confirmation_required",
            "Restoring replaces this Home. Confirm to go on.",
        ));
    }
    let supplied = key.into_supplied()?;
    start_restore(
        home,
        Some(auth.access_client_id),
        supplied,
        confirmation.previous_controller_retired,
        download_url,
    )
    .await
}

pub async fn begin_home_cloud_restore(
    home: &Home,
    supplied: Option<SuppliedBackupKey>,
    previous_controller_retired: bool,
    download_url: &str,
) -> Result<CloudRestoreProgress> {
    home_backups::require_claim_window(home).await?;
    if !previous_controller_retired {
        return Err(home_backups::retirement_confirmation_required());
    }
    start_restore(home, None, supplied, true, download_url).await
}

pub async fn restore_progress(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<Option<CloudRestoreProgress>> {
    require_owner(auth)?;
    Ok(home
        .cloud_backups
        .restore
        .lock()
        .expect("cloud restore lock")
        .clone())
}

pub async fn home_restore_progress(home: &Home) -> Result<Option<CloudRestoreProgress>> {
    home_backups::require_unclaimed_or_home_restored(home).await?;
    Ok(home
        .cloud_backups
        .restore
        .lock()
        .expect("cloud restore lock")
        .clone())
}

async fn start_restore(
    home: &Home,
    access_client_id: Option<Uuid>,
    supplied: Option<SuppliedBackupKey>,
    previous_controller_retired: bool,
    download_url: &str,
) -> Result<CloudRestoreProgress> {
    let link = Arc::clone(home.cloud_backups.link().map_err(|e| cloud_error(&e))?);
    {
        let mut restore = home
            .cloud_backups
            .restore
            .lock()
            .expect("cloud restore lock");
        if matches!(*restore, Some(CloudRestoreProgress::Downloading { .. }))
            || home_backups::restoring(home)
            || home.backup_activity.running()
        {
            return Err(archiver_busy());
        }
        *restore = Some(CloudRestoreProgress::Downloading { received: 0 });
    }
    let download = match link.download(download_url).await {
        Ok(download) => download,
        Err(error) => {
            let error = cloud_error(&error);
            set_restore(home, failed_progress(&error));
            return Err(error);
        }
    };
    let job_home = home.clone();
    tokio::spawn(async move {
        let progress_home = job_home.clone();
        let result = home_backups::restore_from_download(
            &job_home,
            access_client_id,
            supplied,
            previous_controller_retired,
            download,
            move |received| {
                set_restore(
                    &progress_home,
                    CloudRestoreProgress::Downloading { received },
                )
            },
        )
        .await;
        match result {
            Ok(RestoreProgress::Started) => {}
            Ok(RestoreProgress::Received { .. }) => {}
            Err(error) => set_restore(&job_home, failed_progress(&error)),
        }
    });
    Ok(CloudRestoreProgress::Downloading { received: 0 })
}

fn failed_progress(error: &Error) -> CloudRestoreProgress {
    CloudRestoreProgress::Failed {
        code: error.code.clone(),
        message: error.message.clone(),
    }
}

fn set_restore(home: &Home, progress: CloudRestoreProgress) {
    *home
        .cloud_backups
        .restore
        .lock()
        .expect("cloud restore lock") = Some(progress);
}
