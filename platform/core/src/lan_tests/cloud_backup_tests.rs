//! NEM-462: nightly Cloud backups. Owners switch Cloud backup on and off,
//! set its time and take one now; Core runs the nightly backup at the set
//! time in the Home timezone, retries a failure an hour later, keeps the
//! Last backup status and the nights without success, takes a Cloud backup
//! when the Backup key rotates, and restores a Cloud backup over a Local
//! link. Driven through Core's sealed request handler, pairing handshakes
//! and [`cloud_backups::run_due`] at chosen instants.
//!
//! The Archiver is `home_backup_tests`' fake, writing real archives. Convex
//! is faked behind Core's Cloud backup link: it decides entitlement and
//! opt-in, takes uploads and records them, and hands back an archive for a
//! download grant.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use nemu_home::archiver_control::{ArchiverError, LastRestore, RestoreOutcome};
use nemu_home::cloud_backups::{
    self, Attempt, CloudBackupLink, CloudError, CloudStatus, Download, RecordedUpload,
};
use nemu_home::relay_crypto::local_pairing::{RestoreKeyPayload, seal_restore_key_with_ikm};

use nemu_relay::cloud_backup_link::ConvexCloudBackups;

use super::fake_convex::FakeConvex;
use super::fixture::{Home, body_of, code};
use super::home_backup_tests::{
    Backups, FakeArchiver, HOME_BYTES, backups, foreign_backup, home_payload, owner_backup_key,
    unclaimed,
};
use super::local_pairing_tests::start;

type Pending<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

const UPLOAD_URL: &str = "https://convex.test/api/storage/upload?token=t";
const GRANT_URL: &str = "https://convex.test/backups/download?grant=g";

/// Convex, as Cloud backup sees it.
#[derive(Default)]
struct FakeCloud {
    state: Mutex<CloudState>,
}

#[derive(Default)]
struct CloudState {
    entitled: bool,
    opted_in: bool,
    /// Calls to switch Cloud backup off, each deleting the Home's backups.
    opt_outs: usize,
    recorded: Vec<RecordedUpload>,
    /// The generations Core asked to delete older Cloud backups below.
    cleanups: Vec<u32>,
    /// What a download grant hands back.
    archive: Option<Vec<u8>>,
    /// Download grants Core redeemed.
    downloads: Vec<String>,
    /// Upload URLs Core asked for.
    upload_urls: usize,
}

impl FakeCloud {
    fn entitled() -> Arc<Self> {
        let cloud = Self::default();
        cloud.state.lock().unwrap().entitled = true;
        Arc::new(cloud)
    }

    fn recorded(&self) -> Vec<RecordedUpload> {
        self.state.lock().unwrap().recorded.clone()
    }
}

impl CloudBackupLink for FakeCloud {
    fn set_opt_in(&self, on: bool) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if on && !state.entitled {
                return Err(CloudError::NotEntitled);
            }
            if !on {
                state.opt_outs += 1;
                state.recorded.clear();
            }
            state.opted_in = on;
            Ok(())
        })
    }

    fn status(&self) -> Pending<'_, Result<CloudStatus, CloudError>> {
        Box::pin(async move {
            let state = self.state.lock().unwrap();
            Ok(CloudStatus {
                opted_in: state.opted_in,
                plan: if state.entitled {
                    "supporter"
                } else {
                    "community"
                }
                .into(),
                retention: if state.entitled { 2 } else { 0 },
                backups: u32::try_from(state.recorded.len()).unwrap(),
                lapsed_at: None,
                delete_at: None,
            })
        })
    }

    fn upload_url(&self) -> Pending<'_, Result<String, CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            state.upload_urls += 1;
            if !state.opted_in {
                Err(CloudError::NotOptedIn)
            } else if !state.entitled {
                Err(CloudError::NotEntitled)
            } else {
                Ok(UPLOAD_URL.to_string())
            }
        })
    }

    fn record(&self, upload: RecordedUpload) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            self.state.lock().unwrap().recorded.push(upload);
            Ok(())
        })
    }

    fn delete_older_generations(&self, generation: u32) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            state.cleanups.push(generation);
            state
                .recorded
                .retain(|upload| upload.key_generation >= generation);
            Ok(())
        })
    }

    fn identity_epoch<'a>(&'a self, _: &'a str) -> Pending<'a, Result<Option<u64>, CloudError>> {
        Box::pin(async { Ok(None) })
    }

    fn download<'a>(&'a self, url: &'a str) -> Pending<'a, Result<Download, CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            state.downloads.push(url.to_string());
            let archive = state
                .archive
                .clone()
                .ok_or(CloudError::Refused("grant_not_found".into()))?;
            let (send, download) = mpsc::channel(1024);
            for piece in archive.chunks(64 * 1024) {
                send.try_send(Ok(piece.to_vec())).unwrap();
            }
            Ok(download)
        })
    }
}

struct Cloud {
    backups: Backups,
    cloud: Arc<FakeCloud>,
}

impl Cloud {
    fn home(&self) -> &Home {
        &self.backups.home
    }

    fn archiver(&self) -> &FakeArchiver {
        &self.backups.archiver
    }

    async fn ask(&self, action: Value) -> Value {
        self.backups.home.ask(&self.backups.owner, action).await
    }

    async fn status(&self) -> Value {
        body_of(
            self.ask(json!({ "type": "getCloudBackupStatus" })).await,
            "cloudBackupStatus",
        )
    }

    async fn switch_on(&self) {
        let reply = self
            .ask(json!({ "type": "setCloudBackup", "on": true }))
            .await;
        assert_eq!(body_of(reply, "cloudBackupStatus")["enabled"], true);
    }

    async fn run_at(&self, at: DateTime<Utc>) -> Option<Attempt> {
        cloud_backups::run_due(&self.home().state, at)
            .await
            .unwrap()
    }

    fn fail_next(&self, failures: impl IntoIterator<Item = ArchiverError>) {
        self.archiver().failures.lock().unwrap().extend(failures);
    }
}

/// An Owner's Home with Cloud backup's link to a Convex that `cloud` fakes,
/// in the Europe/Berlin timezone.
async fn cloud_home(cloud: Arc<FakeCloud>) -> Cloud {
    let backups = backups().await;
    backups.home.state.cloud_backups.keep(cloud.clone());
    nemu_home::home_timezone::set_at(
        &backups.home.state.db,
        None,
        "Europe/Berlin",
        Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap(),
    )
    .await
    .unwrap();
    Cloud { backups, cloud }
}

/// `hh:mm` on `day` January 2026, Berlin time (UTC+1).
fn berlin(day: u32, hour: u32, minute: u32) -> DateTime<Utc> {
    chrono_tz::Europe::Berlin
        .with_ymd_and_hms(2026, 1, day, hour, minute, 0)
        .unwrap()
        .with_timezone(&Utc)
}

fn failed_disk() -> ArchiverError {
    ArchiverError::Failed("the disk is full".into())
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn cloud_backup_switches_on_only_for_an_entitled_home_and_off_deletes_its_backups() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(Arc::new(FakeCloud::default())).await;

    let status = cloud.status().await;
    assert_eq!(status["enabled"], false);
    assert_eq!(status["backupTime"], "03:30");
    assert_eq!(status["timezone"], "Europe/Berlin");
    assert_eq!(status["cloud"]["plan"], "community");

    // No Owner on the Supporter Plan: Convex refuses, and it stays off.
    let refused = cloud
        .ask(json!({ "type": "setCloudBackup", "on": true }))
        .await;
    assert_eq!(code(&refused), "cloud_backup_not_entitled", "{refused}");
    assert_eq!(cloud.status().await["enabled"], false);

    cloud.cloud.state.lock().unwrap().entitled = true;
    cloud.switch_on().await;
    assert!(cloud.cloud.state.lock().unwrap().opted_in);
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    assert_eq!(cloud.cloud.recorded().len(), 1);

    // Off deletes the Home's Cloud backups, and the nightly backup stops.
    let off = cloud
        .ask(json!({ "type": "setCloudBackup", "on": false }))
        .await;
    assert_eq!(body_of(off, "cloudBackupStatus")["enabled"], false);
    assert_eq!(cloud.cloud.state.lock().unwrap().opt_outs, 1);
    assert!(cloud.cloud.recorded().is_empty());
    assert_eq!(cloud.run_at(berlin(6, 3, 30)).await, None);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn members_are_refused_every_cloud_backup_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;

    for action in [
        json!({ "type": "getCloudBackupStatus" }),
        json!({ "type": "setCloudBackup", "on": true }),
        json!({ "type": "setCloudBackupTime", "time": "01:00" }),
        json!({ "type": "backUpNow" }),
        json!({ "type": "getCloudRestoreProgress" }),
        json!({ "type": "restoreCloudBackup", "confirm": true, "downloadUrl": GRANT_URL }),
    ] {
        let reply = cloud
            .home()
            .ask(&cloud.backups.member, action.clone())
            .await;
        assert_eq!(code(&reply), "owner_required", "{action}: {reply}");
    }
    assert!(!cloud.cloud.state.lock().unwrap().opted_in);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_nightly_backup_runs_once_a_night_at_the_set_time_in_the_home_timezone() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    let (_, generation) = owner_backup_key(&cloud.backups).await;

    // 03:30 Berlin is 02:30 UTC: not yet at 03:29 Berlin, even though it is
    // past 02:30 UTC.
    assert_eq!(cloud.run_at(berlin(5, 3, 29)).await, None);
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    // Once a night.
    assert_eq!(cloud.run_at(berlin(5, 3, 31)).await, None);
    assert_eq!(cloud.run_at(berlin(5, 23, 59)).await, None);

    // The Archiver uploaded to the URL Convex issued, and Convex recorded
    // where it went, its size, Release and key generation. Nothing else.
    let uploads = cloud.archiver().uploads.lock().unwrap().clone();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].0, UPLOAD_URL);
    let recorded = cloud.cloud.recorded();
    assert_eq!(
        recorded,
        [RecordedUpload {
            storage_id: "storage-1".into(),
            sha256: "sha256-1".into(),
            created_at: 1_700_000_000_000,
            bytes: uploads[0].1.len() as u64,
            platform_version: "0.4.10".into(),
            key_generation: generation,
        }]
    );

    let status = cloud.status().await;
    assert_eq!(status["lastBackup"]["state"], "succeeded");
    assert_eq!(status["lastSuccessAt"], "2026-01-05T02:30:00Z");
    assert_eq!(status["nightsWithoutSuccess"], 0);
    assert_eq!(status["banner"], false);
    assert_eq!(status["cloud"]["backups"], 1);

    // An Owner moves it to 01:15; the next night runs then.
    let moved = cloud
        .ask(json!({ "type": "setCloudBackupTime", "time": "01:15" }))
        .await;
    assert_eq!(body_of(moved, "cloudBackupStatus")["backupTime"], "01:15");
    let bad = cloud
        .ask(json!({ "type": "setCloudBackupTime", "time": "25:00" }))
        .await;
    assert_eq!(code(&bad), "invalid_backup_time", "{bad}");
    assert_eq!(cloud.run_at(berlin(6, 1, 14)).await, None);
    assert_eq!(
        cloud.run_at(berlin(6, 1, 15)).await,
        Some(Attempt::Succeeded)
    );
    assert_eq!(cloud.cloud.recorded().len(), 2);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_failed_night_is_retried_an_hour_later_and_three_lost_nights_show_the_banner() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;

    for night in 1..=3u32 {
        let day = 4 + night;
        cloud.fail_next([failed_disk(), failed_disk()]);
        let first = cloud.run_at(berlin(day, 3, 30)).await.unwrap();
        assert!(matches!(first, Attempt::Failed { .. }), "{first:?}");
        let status = cloud.status().await;
        assert_eq!(status["lastBackup"]["state"], "failed");
        assert_eq!(status["lastBackup"]["code"], "backup_failed");
        // The night isn't lost until its retry fails.
        assert_eq!(status["nightsWithoutSuccess"], night - 1);
        assert_eq!(
            status["nextBackupAt"],
            json!(berlin(day, 4, 30).to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        );

        assert_eq!(cloud.run_at(berlin(day, 4, 29)).await, None);
        let retry = cloud.run_at(berlin(day, 4, 30)).await.unwrap();
        assert!(matches!(retry, Attempt::Failed { .. }), "{retry:?}");
        // Once only.
        assert_eq!(cloud.run_at(berlin(day, 5, 30)).await, None);
        let status = cloud.status().await;
        assert_eq!(status["nightsWithoutSuccess"], night);
        assert_eq!(status["banner"], night >= 3, "night {night}");
    }
    assert!(cloud.cloud.recorded().is_empty());

    // A night whose retry succeeds is a good night: the count and the banner
    // go.
    cloud.fail_next([failed_disk()]);
    cloud.run_at(berlin(8, 3, 30)).await.unwrap();
    assert_eq!(
        cloud.run_at(berlin(8, 4, 30)).await,
        Some(Attempt::Succeeded)
    );
    let status = cloud.status().await;
    assert_eq!(status["nightsWithoutSuccess"], 0);
    assert_eq!(status["banner"], false);
    assert_eq!(status["lastBackup"]["state"], "succeeded");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_night_is_skipped_during_an_update_and_a_backup_over_4_gib_says_how_to_fix_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;

    cloud.fail_next([ArchiverError::UpdateRunning]);
    let skipped = cloud.run_at(berlin(5, 3, 30)).await.unwrap();
    assert!(matches!(skipped, Attempt::Skipped { .. }), "{skipped:?}");
    let status = cloud.status().await;
    assert_eq!(status["lastBackup"]["state"], "skipped");
    assert_eq!(status["lastBackup"]["reason"], "An Update was running.");
    assert_eq!(status["nightsWithoutSuccess"], 1);
    // A skipped night isn't retried.
    assert_eq!(cloud.run_at(berlin(5, 4, 30)).await, None);

    cloud.fail_next([ArchiverError::TooLarge, ArchiverError::TooLarge]);
    cloud.run_at(berlin(6, 3, 30)).await.unwrap();
    let status = cloud.status().await;
    assert_eq!(status["lastBackup"]["state"], "failed");
    assert_eq!(status["lastBackup"]["code"], "backup_too_large");
    let reason = status["lastBackup"]["reason"].as_str().unwrap();
    assert!(reason.contains("4 GiB"), "{reason}");
    assert!(reason.contains("History budget"), "{reason}");
    assert!(reason.contains("local backup"), "{reason}");
    assert!(cloud.cloud.recorded().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_lapsed_plan_skips_the_night_without_uploading() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    cloud.cloud.state.lock().unwrap().entitled = false;

    let skipped = cloud.run_at(berlin(5, 3, 30)).await.unwrap();
    assert_eq!(
        skipped,
        Attempt::Skipped {
            code: "cloud_backup_not_entitled".into(),
            reason: "No Owner of this Home is on the Supporter Plan or above.".into(),
        }
    );
    assert!(cloud.archiver().uploads.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn back_up_now_takes_a_cloud_backup_and_reports_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;

    let off = cloud.ask(json!({ "type": "backUpNow" })).await;
    assert_eq!(code(&off), "cloud_backup_off", "{off}");

    cloud.switch_on().await;
    let started = cloud.ask(json!({ "type": "backUpNow" })).await;
    body_of(started, "cloudBackupStatus");
    wait_for(|| !cloud.cloud.recorded().is_empty()).await;
    wait_for_status(&cloud, |status| {
        status["lastBackup"]["state"] == "succeeded"
    })
    .await;
    // Back up now doesn't use up the night.
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_new_backup_key_takes_a_cloud_backup_then_deletes_older_generations() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    let (_, before) = owner_backup_key(&cloud.backups).await;
    nemu_home::cloud_backups::spawn_rotation_watch(cloud.home().state.clone());

    let after = rotate(&cloud).await;
    assert_eq!(after, before + 1);

    wait_for(|| {
        cloud
            .cloud
            .recorded()
            .iter()
            .any(|u| u.key_generation == after)
    })
    .await;
    // Once the new generation's backup is recorded, the older ones go.
    wait_for(|| cloud.cloud.state.lock().unwrap().cleanups.contains(&after)).await;
    let recorded = cloud.cloud.recorded();
    assert!(
        recorded.iter().all(|upload| upload.key_generation == after),
        "{recorded:?}"
    );
}

/// NEM-497: a Controller Convex refused as replaced by a restore takes no
/// more Cloud backups, so it doesn't record a failure every night.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_replaced_controller_takes_no_more_cloud_backups() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    cloud.home().state.system.record_controller_replaced();

    assert_eq!(cloud.run_at(berlin(5, 3, 30)).await, None);
    assert!(cloud.archiver().uploads.lock().unwrap().is_empty());
    assert!(cloud.status().await["lastBackup"].is_null());
}

/// The Home a restore brought runs during the Archiver's health gate, while
/// the Archiver still holds its lock. The Cloud backup it owes waits until
/// the restore is kept: no upload URL from Convex, no `backup_busy`.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_restored_home_takes_its_cloud_backup_only_once_its_restore_is_kept() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    // A backup is owed whatever the time: the Backup key rotated.
    let after = rotate(&cloud).await;
    let asked_before = cloud.cloud.state.lock().unwrap().upload_urls;
    *cloud.archiver().last.lock().unwrap() = Some(LastRestore {
        outcome: RestoreOutcome::Running { started_at: 1 },
        carry_over: Vec::new(),
    });
    cloud.fail_next([ArchiverError::Busy]);

    cloud_backups::spawn(cloud.home().state.clone());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        cloud.cloud.state.lock().unwrap().upload_urls,
        asked_before,
        "no upload URL while the restore runs"
    );
    assert_eq!(
        cloud.status().await["lastBackup"]["state"],
        "succeeded",
        "nothing recorded while the restore runs"
    );

    // The Archiver keeps the restore and lets go of its lock.
    cloud.archiver().failures.lock().unwrap().clear();
    *cloud.archiver().last.lock().unwrap() = Some(LastRestore {
        outcome: RestoreOutcome::Restored {
            started_at: 1,
            finished_at: 2,
            platform_version: "0.4.0".into(),
            migrated: false,
        },
        carry_over: Vec::new(),
    });
    wait_for(|| {
        cloud
            .cloud
            .recorded()
            .iter()
            .any(|u| u.key_generation == after)
    })
    .await;
    wait_for_status(&cloud, |status| {
        status["lastBackup"]["state"] == "succeeded"
    })
    .await;
}

/// Demotes a second Owner, which rotates the Backup key. Returns the new
/// generation.
async fn rotate(cloud: &Cloud) -> u32 {
    let household = &cloud.backups;
    household
        .home
        .member(Some("owner-2"), "second@example.com", "owner", "active")
        .await;
    let second = super::fixture::pair(
        &household.home,
        83,
        super::fixture::identity_body("owner-2", "second@example.com"),
    )
    .await;
    let demoted = cloud
        .ask(json!({
            "type": "setMemberRole", "memberId": second.membership_id, "role": "member",
        }))
        .await;
    assert_eq!(demoted["member"]["role"], "member", "{demoted}");
    owner_backup_key(&cloud.backups).await.1
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rotations_cloud_backup_is_retried_until_older_generations_are_deleted() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    // No rotation watch runs: what is owed survives a restart.
    let after = rotate(&cloud).await;
    cloud.fail_next([failed_disk()]);

    assert!(matches!(
        cloud.run_at(berlin(5, 10, 0)).await,
        Some(Attempt::Failed { .. })
    ));
    // The failed rotation backup waits an hour, like a nightly retry.
    assert_eq!(cloud.run_at(berlin(5, 10, 30)).await, None);
    assert_eq!(
        cloud.run_at(berlin(5, 11, 0)).await,
        Some(Attempt::Succeeded)
    );
    assert!(cloud.cloud.state.lock().unwrap().cleanups.contains(&after));
    let recorded = cloud.cloud.recorded();
    assert!(
        recorded.iter().all(|upload| upload.key_generation == after),
        "{recorded:?}"
    );
    // Nothing more is owed until the next night.
    assert_eq!(cloud.run_at(berlin(5, 12, 0)).await, None);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_restores_a_cloud_backup_on_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    let (_, generation) = owner_backup_key(&cloud.backups).await;
    let uploaded = cloud.archiver().uploads.lock().unwrap()[0].1.clone();
    cloud.cloud.state.lock().unwrap().archive = Some(uploaded);

    let restore =
        json!({ "type": "restoreCloudBackup", "confirm": true, "downloadUrl": GRANT_URL });
    let over_relay = cloud
        .home()
        .ask_over_relay(&cloud.backups.owner, restore.clone())
        .await;
    assert_eq!(code(&over_relay), "unsupported_action", "{over_relay}");
    let unconfirmed = cloud
        .ask(json!({ "type": "restoreCloudBackup", "confirm": false, "downloadUrl": GRANT_URL }))
        .await;
    assert_eq!(code(&unconfirmed), "confirmation_required", "{unconfirmed}");

    // This Controller holds the backup's key: no key needed.
    let started = cloud.ask(restore).await;
    assert_eq!(
        body_of(started, "cloudRestoreProgress")["progress"]["state"],
        "downloading"
    );
    wait_for(|| !cloud.archiver().restored.lock().unwrap().is_empty()).await;
    let restored = cloud.archiver().restored.lock().unwrap()[0].clone();
    assert_eq!(restored.key_generation, generation);
    assert!(restored.payload == home_payload(HOME_BYTES));
    assert_eq!(cloud.cloud.state.lock().unwrap().downloads, [GRANT_URL]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_failed_cloud_restore_download_says_why() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    // Convex hands back something that isn't a Home backup.
    cloud.cloud.state.lock().unwrap().archive = Some(b"not a backup at all".to_vec());

    let started = cloud
        .ask(json!({ "type": "restoreCloudBackup", "confirm": true, "downloadUrl": GRANT_URL }))
        .await;
    body_of(started, "cloudRestoreProgress");
    let mut progress = Value::Null;
    for _ in 0..100 {
        progress = body_of(
            cloud
                .ask(json!({ "type": "getCloudRestoreProgress" }))
                .await,
            "cloudRestoreProgress",
        )["progress"]
            .clone();
        if progress["state"] == "failed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(progress["code"], "not_a_backup", "{progress}");
    assert!(cloud.archiver().restored.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restore_a_home_on_new_hardware_from_a_cloud_backup() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, archiver) = unclaimed().await;
    let cloud = FakeCloud::entitled();
    home.state.cloud_backups.keep(cloud.clone());
    let foreign = foreign_backup();
    cloud.state.lock().unwrap().archive = Some(foreign.archive.clone());

    // The backup is another Controller's: the Owner must confirm that one
    // is retired (NEM-147) before anything downloads.
    let unconfirmed = start(&home).await;
    let refused = home
        .handshake(json!({
            "type": "beginHomeCloudRestore",
            "runId": unconfirmed.run_id,
            "downloadUrl": GRANT_URL,
        }))
        .await;
    assert_eq!(
        code(&refused),
        "retirement_confirmation_required",
        "{refused}"
    );

    // The Owner's Access Client passes the Backup key, sealed to the
    // Controller's signed start, and the grant's URL; the Controller
    // downloads the archive itself.
    let started = start(&home).await;
    let sealed = seal_restore_key_with_ikm(
        &started.start(),
        &RestoreKeyPayload::BackupKey(foreign.key),
        &[3u8; 32],
    )
    .unwrap();
    let reply = home
        .handshake(json!({
            "type": "beginHomeCloudRestore",
            "runId": started.run_id,
            "sealedKey": sealed,
            "previousControllerRetired": true,
            "downloadUrl": GRANT_URL,
        }))
        .await;
    assert_eq!(
        body_of(reply, "cloudRestoreProgress")["progress"]["state"],
        "downloading"
    );
    wait_for(|| !archiver.restored.lock().unwrap().is_empty()).await;
    assert_eq!(archiver.restored.lock().unwrap()[0].key_generation, 4);

    // Over the Relay, never.
    let over_relay = home
        .handshake_on(
            nemu_relay::handler::RequestPath::RELAY,
            json!({
                "type": "beginHomeCloudRestore",
                "runId": uuid::Uuid::nil(),
                "downloadUrl": GRANT_URL,
            }),
        )
        .await;
    assert_eq!(code(&over_relay), "needs_local_link", "{over_relay}");
}

async fn wait_for(mut done: impl FnMut() -> bool) {
    for _ in 0..250 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out");
}

async fn wait_for_status(cloud: &Cloud, done: impl Fn(&Value) -> bool) {
    for _ in 0..250 {
        if done(&cloud.status().await) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out: {}", cloud.status().await);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_cloud_backup_link_talks_to_convex_over_the_controller_session() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let convex = FakeConvex::start(&home).await;
    let link = convex.link(&home);
    link.sessions.register(&home.state.db).await.unwrap();
    let cloud = ConvexCloudBackups::new(&link.site_url, Arc::clone(&link.sessions));

    // Convex's refusals come back as what they mean.
    assert_eq!(cloud.upload_url().await, Err(CloudError::NotEntitled));
    assert_eq!(
        cloud.delete_older_generations(2).await,
        Err(CloudError::Refused("no_current_backup".into()))
    );

    let archive: Vec<u8> = (0..200_000u32).map(|i| (i % 253) as u8).collect();
    convex.entitle_cloud_backup(archive.clone());
    let upload_url = cloud.upload_url().await.unwrap();
    assert!(
        upload_url.ends_with("/api/storage/upload?token=t"),
        "{upload_url}"
    );
    cloud
        .record(RecordedUpload {
            storage_id: "kg2storage".into(),
            sha256: "c2hhMjU2".into(),
            created_at: 1_700_000_000_000,
            bytes: 4096,
            platform_version: "0.4.10".into(),
            key_generation: 3,
        })
        .await
        .unwrap();
    // The record carries the four fields Convex may know, and the storage
    // reference with the upload's SHA-256, which ties it to this Home. No
    // key.
    assert_eq!(
        convex.cloud_records(),
        [json!({
            "storageId": "kg2storage",
            "sha256": "c2hhMjU2",
            "createdAt": 1_700_000_000_000i64,
            "bytes": 4096,
            "platformVersion": "0.4.10",
            "keyGeneration": 3,
        })]
    );

    // A grant downloads with the Controller session, through Convex's
    // redirect to storage.
    let grant = format!("{}/backups/download?grant=g", link.site_url);
    let mut download = cloud.download(&grant).await.unwrap();
    let mut downloaded = Vec::new();
    while let Some(piece) = download.recv().await {
        downloaded.extend(piece.unwrap());
    }
    assert!(downloaded == archive);
    let unknown = format!("{}/backups/download?grant=other", link.site_url);
    assert_eq!(
        cloud.download(&unknown).await.err(),
        Some(CloudError::Refused("grant_not_found".into()))
    );
    // The session goes only to this Controller's own Convex.
    assert_eq!(
        cloud
            .download("https://elsewhere.test/backups/download?grant=g")
            .await
            .err(),
        Some(CloudError::Refused("not_a_download_grant".into()))
    );
}
