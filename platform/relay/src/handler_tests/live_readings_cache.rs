use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};

use nemu_home::cloud_backups::{
    CloudBackupLink, CloudError, CloudStatus, Download, RecordedUpload, UploadGrant,
};

use super::*;

async fn ask(home: &Home, client: &mut Client, request_id: &str, action: Value) -> Value {
    let sent = client.seal(request_id, action);
    home.exchange(client, &sent).await
}

async fn system_status(home: &Home, client: &mut Client, request_id: &str) -> Value {
    let reply = ask(
        home,
        client,
        request_id,
        json!({ "type": "getSystemStatus" }),
    )
    .await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    reply
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_second_system_status_read_within_15_seconds_is_served_from_the_cache() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    assert_eq!(
        system_status(&home, &mut owner, "first").await["replaced"],
        false
    );

    home.state().home.system.record_controller_replaced();

    assert_eq!(
        system_status(&home, &mut owner, "second").await["replaced"],
        false,
        "the cached System status is served until its 15 seconds are up"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn system_status_is_read_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    assert_eq!(
        system_status(&home, &mut owner, "first").await["replaced"],
        false
    );

    home.state().home.system.record_controller_replaced();

    assert_eq!(
        system_status(&home, &mut owner, "second").await["replaced"],
        true
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_read_the_same_cached_system_status() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;

    let mut owners = system_status(&home, &mut owner, "owner").await;
    let mut members = system_status(&home, &mut member, "member").await;
    owners["requestId"] = Value::Null;
    members["requestId"] = Value::Null;

    assert_eq!(owners, members);
}

async fn health_trend(home: &Home, client: &mut Client, request_id: &str) -> Vec<Value> {
    let reply = ask(
        home,
        client,
        request_id,
        json!({ "type": "getHealthTrend" }),
    )
    .await;
    assert_eq!(reply["type"], "healthTrend", "{reply}");
    reply["samples"].as_array().unwrap().clone()
}

async fn add_sample(home: &Home) {
    test_support::execute_sql(
        &home.state().home.db,
        "INSERT INTO health_trend_samples (sampled_at, cpu_percent) VALUES (now(), 12.5)"
            .to_string(),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_second_health_trend_read_within_15_seconds_is_served_from_the_cache() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let before = health_trend(&home, &mut owner, "first").await;

    add_sample(&home).await;

    assert_eq!(
        health_trend(&home, &mut owner, "second").await,
        before,
        "the cached Health trend is served until its 15 seconds are up"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_health_trend_is_read_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let before = health_trend(&home, &mut owner, "first").await;

    add_sample(&home).await;

    assert_eq!(
        health_trend(&home, &mut owner, "second").await.len(),
        before.len() + 1
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_health_trend_read_since_a_moment_is_not_answered_with_another_moments_trend() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    add_sample(&home).await;
    assert_eq!(health_trend(&home, &mut owner, "all").await.len(), 1);

    let reply = ask(
        &home,
        &mut owner,
        "since",
        json!({ "type": "getHealthTrend", "since": chrono::Utc::now() }),
    )
    .await;

    assert_eq!(reply["samples"], json!([]), "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_health_trend_read_since_a_moment_is_read_fresh_every_time() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let since = json!({ "type": "getHealthTrend", "since": chrono::Utc::now() });
    let first = ask(&home, &mut owner, "first", since.clone()).await;
    assert_eq!(first["samples"], json!([]), "{first}");

    add_sample(&home).await;

    let second = ask(&home, &mut owner, "second", since).await;
    assert_eq!(second["samples"].as_array().unwrap().len(), 1, "{second}");
}

#[derive(Default)]
struct CountingCloud {
    status_calls: AtomicUsize,
}

type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

impl CountingCloud {
    fn status_calls(&self) -> usize {
        self.status_calls.load(Ordering::SeqCst)
    }
}

impl CloudBackupLink for CountingCloud {
    fn set_opt_in(&self, _on: bool) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Ok(()) })
    }

    fn status(&self) -> Pending<'_, Result<CloudStatus, CloudError>> {
        self.status_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {
            Ok(CloudStatus {
                opted_in: true,
                plan: "supporter".into(),
                retention: 2,
                backups: 0,
                lapsed_at: None,
                delete_at: None,
                used_bytes: None,
                allowed_bytes: None,
            })
        })
    }

    fn upload_url(&self, _generation: u32) -> Pending<'_, Result<UploadGrant, CloudError>> {
        Box::pin(async { Err(CloudError::Unavailable("not in this test".into())) })
    }

    fn record(&self, _upload: RecordedUpload) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Ok(()) })
    }

    fn delete_older_generations(&self, _generation: u32) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async { Ok(()) })
    }

    fn download<'a>(&'a self, _url: &'a str) -> Pending<'a, Result<Download, CloudError>> {
        Box::pin(async { Err(CloudError::Unavailable("not in this test".into())) })
    }

    fn identity_epoch<'a>(&'a self, _: &'a str) -> Pending<'a, Result<Option<u64>, CloudError>> {
        Box::pin(async { Ok(None) })
    }
}

async fn cloud_home(cache: Arc<nemu_home::cache::Cache>) -> (Home, Arc<CountingCloud>) {
    let cloud = Arc::new(CountingCloud::default());
    let home = Home::configured(|home| home.cache = cache).await;
    home.state().home.cloud_backups.keep(cloud.clone());
    (home, cloud)
}

async fn set_cloud_backup(home: &Home, client: &mut Client, request_id: &str, action: Value) {
    let reply = ask(home, client, request_id, action).await;
    assert_eq!(reply["type"], "cloudBackupStatus", "{reply}");
}

async fn switch_cloud_backup_off(home: &Home, client: &mut Client) {
    set_cloud_backup(
        home,
        client,
        "start-off",
        json!({ "type": "setCloudBackup", "on": false }),
    )
    .await;
    set_cloud_backup(
        home,
        client,
        "start-time",
        json!({ "type": "setCloudBackupTime", "time": "03:30" }),
    )
    .await;
}

async fn cloud_backup_status(home: &Home, client: &mut Client, request_id: &str) -> Value {
    let reply = ask(
        home,
        client,
        request_id,
        json!({ "type": "getCloudBackupStatus" }),
    )
    .await;
    assert_eq!(reply["type"], "cloudBackupStatus", "{reply}");
    reply
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_second_cloud_backup_status_read_within_15_seconds_does_not_call_convex() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, cloud) = cloud_home(test_support::cache_over(Arc::new(
        test_support::MemoryCache::default(),
    )))
    .await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let first = cloud_backup_status(&home, &mut owner, "first").await;
    assert_eq!(first["cloud"]["plan"], "supporter", "{first}");

    let second = cloud_backup_status(&home, &mut owner, "second").await;

    assert_eq!(second, first);
    assert_eq!(cloud.status_calls(), 1, "the second read asks Convex again");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_changed_cloud_backup_setting_shows_on_the_next_read() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, _cloud) = cloud_home(test_support::cache_over(Arc::new(
        test_support::MemoryCache::default(),
    )))
    .await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    switch_cloud_backup_off(&home, &mut owner).await;
    let before = cloud_backup_status(&home, &mut owner, "before").await;
    assert_eq!(before["enabled"], false, "{before}");
    assert_eq!(before["backupTime"], "03:30", "{before}");

    let switched = ask(
        &home,
        &mut owner,
        "on",
        json!({ "type": "setCloudBackup", "on": true }),
    )
    .await;
    assert_eq!(switched["enabled"], true, "{switched}");
    assert_eq!(
        cloud_backup_status(&home, &mut owner, "after-on").await["enabled"],
        true
    );

    let moved = ask(
        &home,
        &mut owner,
        "time",
        json!({ "type": "setCloudBackupTime", "time": "01:15" }),
    )
    .await;
    assert_eq!(moved["backupTime"], "01:15", "{moved}");
    assert_eq!(
        cloud_backup_status(&home, &mut owner, "after-time").await["backupTime"],
        "01:15"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn cloud_backup_status_is_read_and_changed_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, cloud) = cloud_home(test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    switch_cloud_backup_off(&home, &mut owner).await;
    assert_eq!(
        cloud_backup_status(&home, &mut owner, "first").await["enabled"],
        false
    );

    let switched = ask(
        &home,
        &mut owner,
        "on",
        json!({ "type": "setCloudBackup", "on": true }),
    )
    .await;
    assert_eq!(switched["enabled"], true, "{switched}");

    let after = cloud_backup_status(&home, &mut owner, "after").await;
    assert_eq!(after["enabled"], true, "{after}");
    assert_eq!(after["cloud"]["plan"], "supporter", "{after}");
    assert_eq!(cloud.status_calls(), 5, "every read and change asks Convex");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_is_refused_cloud_backup_status_even_when_an_owner_warmed_the_cache() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, _cloud) = cloud_home(test_support::cache_over(Arc::new(
        test_support::MemoryCache::default(),
    )))
    .await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    cloud_backup_status(&home, &mut owner, "warm").await;

    let reply = ask(
        &home,
        &mut member,
        "member",
        json!({ "type": "getCloudBackupStatus" }),
    )
    .await;

    assert_eq!(reply["error"]["code"], "owner_required", "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_home_timezone_change_shows_in_cloud_backup_status_on_the_next_read() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, _cloud) = cloud_home(test_support::cache_over(Arc::new(
        test_support::MemoryCache::default(),
    )))
    .await;
    test_support::clear_home_timezone_and_location(&home.state().home.db).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    set_cloud_backup(
        &home,
        &mut owner,
        "on",
        json!({ "type": "setCloudBackup", "on": true }),
    )
    .await;
    let before = cloud_backup_status(&home, &mut owner, "before").await;
    assert_eq!(before["timezone"], Value::Null, "{before}");

    let set = ask(
        &home,
        &mut owner,
        "timezone",
        json!({ "type": "setHomeTimezone", "timezone": "Pacific/Auckland" }),
    )
    .await;
    assert_eq!(set["timezone"], "Pacific/Auckland", "{set}");

    let after = cloud_backup_status(&home, &mut owner, "after").await;
    assert_eq!(after["timezone"], "Pacific/Auckland", "{after}");
    assert_ne!(after["nextBackupAt"], before["nextBackupAt"], "{after}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_new_test_home_starts_with_the_default_cloud_backup_schedule() {
    let _home = test_support::HOME_TABLES.lock().await;
    let (home, _cloud) = cloud_home(test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    for (request_id, action) in [
        ("on", json!({ "type": "setCloudBackup", "on": true })),
        (
            "time",
            json!({ "type": "setCloudBackupTime", "time": "01:17" }),
        ),
    ] {
        set_cloud_backup(&home, &mut owner, request_id, action).await;
    }

    let (next, _cloud) = cloud_home(test_support::down_cache()).await;
    let mut owner = next.client("user_owner", "owner", 1).await;

    let fresh = cloud_backup_status(&next, &mut owner, "next").await;
    assert_eq!(fresh["enabled"], false, "{fresh}");
    assert_eq!(fresh["backupTime"], "03:30", "{fresh}");
}
