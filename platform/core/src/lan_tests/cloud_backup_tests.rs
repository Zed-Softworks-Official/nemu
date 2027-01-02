use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use nemu_home::archiver_control::{ArchiverError, LastRestore, RestoreOutcome};
use nemu_home::cloud_backups::{
    self, Attempt, CloudBackupLink, CloudError, CloudStatus, Download, RecordedUpload, UploadGrant,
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

#[derive(Default)]
struct FakeCloud {
    state: Mutex<CloudState>,
}

#[derive(Default)]
struct CloudState {
    entitled: bool,
    opted_in: bool,
    opt_outs: usize,
    recorded: Vec<RecordedUpload>,
    cleanups: Vec<u32>,
    archive: Option<Vec<u8>>,
    downloads: Vec<String>,
    upload_urls: usize,
    full: bool,
    remaining: Option<u64>,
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
                retention: if state.entitled { 7 } else { 0 },
                backups: u32::try_from(state.recorded.len()).unwrap(),
                lapsed_at: None,
                delete_at: None,
                used_bytes: None,
                allowed_bytes: None,
            })
        })
    }

    fn upload_url(&self, _generation: u32) -> Pending<'_, Result<UploadGrant, CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            state.upload_urls += 1;
            if !state.opted_in {
                Err(CloudError::NotOptedIn)
            } else if !state.entitled {
                Err(CloudError::NotEntitled)
            } else {
                Ok(UploadGrant {
                    upload_url: UPLOAD_URL.to_string(),
                    remaining_bytes: state.remaining,
                })
            }
        })
    }

    fn record(&self, upload: RecordedUpload) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            let mut state = self.state.lock().unwrap();
            if state.full {
                return Err(CloudError::StorageLimit);
            }
            state.recorded.push(upload);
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

    assert_eq!(cloud.run_at(berlin(5, 3, 29)).await, None);
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    assert_eq!(cloud.run_at(berlin(5, 3, 31)).await, None);
    assert_eq!(cloud.run_at(berlin(5, 23, 59)).await, None);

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
        assert_eq!(status["nightsWithoutSuccess"], night - 1);
        assert_eq!(
            status["nextBackupAt"],
            json!(berlin(day, 4, 30).to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        );

        assert_eq!(cloud.run_at(berlin(day, 4, 29)).await, None);
        let retry = cloud.run_at(berlin(day, 4, 30)).await.unwrap();
        assert!(matches!(retry, Attempt::Failed { .. }), "{retry:?}");
        assert_eq!(cloud.run_at(berlin(day, 5, 30)).await, None);
        let status = cloud.status().await;
        assert_eq!(status["nightsWithoutSuccess"], night);
        assert_eq!(status["banner"], night >= 3, "night {night}");
    }
    assert!(cloud.cloud.recorded().is_empty());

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
    assert_eq!(cloud.run_at(berlin(5, 4, 30)).await, None);

    cloud.fail_next([ArchiverError::OsUpdateRunning]);
    cloud.run_at(berlin(6, 3, 30)).await.unwrap();
    let status = cloud.status().await;
    assert_eq!(status["lastBackup"]["state"], "skipped");
    assert_eq!(status["lastBackup"]["code"], "os_update_running");
    assert_eq!(status["lastBackup"]["reason"], "An OS update was running.");
    assert_eq!(cloud.run_at(berlin(6, 4, 30)).await, None);

    cloud.fail_next([ArchiverError::TooLarge, ArchiverError::TooLarge]);
    cloud.run_at(berlin(7, 3, 30)).await.unwrap();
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
async fn a_backup_refused_for_storage_waits_for_the_next_night_and_says_what_to_do() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    cloud.cloud.state.lock().unwrap().full = true;

    for night in 1..=3u32 {
        let day = 4 + night;
        let refused = cloud.run_at(berlin(day, 3, 30)).await.unwrap();
        assert!(matches!(refused, Attempt::Failed { .. }), "{refused:?}");
        for hour in 4..24 {
            assert_eq!(cloud.run_at(berlin(day, hour, 30)).await, None);
        }
        assert_eq!(
            cloud.archiver().uploads.lock().unwrap().len(),
            night as usize
        );
        let status = cloud.status().await;
        assert_eq!(status["lastBackup"]["state"], "failed");
        assert_eq!(status["lastBackup"]["code"], "storage_limit");
        let reason = status["lastBackup"]["reason"].as_str().unwrap();
        assert!(reason.contains("local backup"), "{reason}");
        assert!(!reason.contains("History budget"), "{reason}");
        assert_eq!(status["nightsWithoutSuccess"], night);
        assert_eq!(status["banner"], night >= 3, "night {night}");
    }

    cloud.cloud.state.lock().unwrap().full = false;
    assert_eq!(
        cloud.run_at(berlin(8, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_larger_than_the_remaining_storage_is_stopped_before_it_is_stored() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    cloud.cloud.state.lock().unwrap().remaining = Some(100);

    cloud.run_at(berlin(5, 3, 30)).await.unwrap();

    assert!(cloud.archiver().uploads.lock().unwrap().is_empty());
    assert!(cloud.cloud.recorded().is_empty());
    assert_eq!(cloud.status().await["lastBackup"]["code"], "storage_limit");
    assert_eq!(cloud.run_at(berlin(5, 4, 30)).await, None);

    cloud.cloud.state.lock().unwrap().remaining = Some(1_000_000_000);
    assert_eq!(
        cloud.run_at(berlin(6, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rotation_refused_for_storage_is_tried_again_a_day_later_not_every_hour() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let cloud = cloud_home(FakeCloud::entitled()).await;
    cloud.switch_on().await;
    assert_eq!(
        cloud.run_at(berlin(5, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    let after = rotate(&cloud).await;
    cloud.cloud.state.lock().unwrap().full = true;

    assert!(matches!(
        cloud.run_at(berlin(5, 10, 0)).await,
        Some(Attempt::Failed { .. })
    ));
    for hour in 11..24 {
        assert_eq!(cloud.run_at(berlin(5, hour, 0)).await, None);
    }
    assert!(!cloud.cloud.state.lock().unwrap().cleanups.contains(&after));

    cloud.cloud.state.lock().unwrap().full = false;
    assert_eq!(
        cloud.run_at(berlin(6, 3, 30)).await,
        Some(Attempt::Succeeded)
    );
    assert!(cloud.cloud.state.lock().unwrap().cleanups.contains(&after));
    assert_eq!(cloud.run_at(berlin(6, 10, 0)).await, None);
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
            reason: "No Owner of this Home is on Nemu Cloud or Nemu Cloud Plus.".into(),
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
    wait_for(|| cloud.cloud.state.lock().unwrap().cleanups.contains(&after)).await;
    let recorded = cloud.cloud.recorded();
    assert!(
        recorded.iter().all(|upload| upload.key_generation == after),
        "{recorded:?}"
    );
}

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
    let after = rotate(&cloud).await;
    cloud.fail_next([failed_disk()]);

    assert!(matches!(
        cloud.run_at(berlin(5, 10, 0)).await,
        Some(Attempt::Failed { .. })
    ));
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
    link.sessions
        .register(&home.state.db, &home.state.system)
        .await
        .unwrap();
    let cloud = ConvexCloudBackups::new(&link.site_url, Arc::clone(&link.sessions));

    assert_eq!(cloud.upload_url(3).await, Err(CloudError::NotEntitled));
    assert_eq!(
        cloud.delete_older_generations(2).await,
        Err(CloudError::Refused("no_current_backup".into()))
    );

    let archive: Vec<u8> = (0..200_000u32).map(|i| (i % 253) as u8).collect();
    convex.entitle_cloud_backup(archive.clone());
    let grant = cloud.upload_url(3).await.unwrap();
    assert!(
        grant.upload_url.ends_with("/api/storage/upload?token=t"),
        "{grant:?}"
    );
    assert_eq!(grant.remaining_bytes, None);
    assert_eq!(
        convex.cloud_upload_requests(),
        [json!({ "keyGeneration": 3 })]
    );
    assert_eq!(cloud.status().await.unwrap().allowed_bytes, None);
    let upload = RecordedUpload {
        storage_id: "kg2storage".into(),
        sha256: "c2hhMjU2".into(),
        created_at: 1_700_000_000_000,
        bytes: 4096,
        platform_version: "0.4.10".into(),
        key_generation: 3,
    };
    cloud.record(upload.clone()).await.unwrap();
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

    convex.fill_cloud_storage();
    assert_eq!(
        cloud.upload_url(3).await.unwrap().remaining_bytes,
        Some(4000)
    );
    assert_eq!(cloud.record(upload).await, Err(CloudError::StorageLimit));
    let full = cloud.status().await.unwrap();
    assert_eq!(
        (full.used_bytes, full.allowed_bytes),
        (Some(999_996_000), Some(1_000_000_000))
    );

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
    assert_eq!(
        cloud
            .download("https://elsewhere.test/backups/download?grant=g")
            .await
            .err(),
        Some(CloudError::Refused("not_a_download_grant".into()))
    );
}
