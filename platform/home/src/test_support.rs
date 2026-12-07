//! Test doubles for crates that test against a [`Home`] (behind the
//! `test-support` feature). They stand in for the adapters and the host
//! Updater exactly as an unconfigured MQTT client and a missing Updater
//! socket behave, so tests see the same results they always have.

use std::sync::Arc;

use serde_json::{Value as JsonValue, json};

use crate::command_publisher::{CommandPublisher, PublishFuture};
use crate::crypto::{ControllerEncryptionKey, ControllerKeypair};
use crate::devices::Protocol;
use crate::identity::ControllerIdentity;
use crate::service_log::{
    LogReaderFailure, LoggedService, ServiceLogFuture, ServiceLogReader, ServiceLogSnapshot,
    ServiceLogTail,
};
use crate::state::{DbPool, HealthFlags, Home};
use crate::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UPDATER_UNAVAILABLE, UpdaterControl,
};

/// A [`CommandPublisher`] with no bridges configured: every publish fails
/// as it would on an MQTT client with no bridge for the protocol, and
/// cancelling a commission has nothing to cancel.
#[derive(Debug, Default)]
pub(crate) struct NullPublisher;

fn not_configured<T>(protocol: Protocol) -> Result<T, String> {
    Err(format!("{protocol} bridge is not configured"))
}

impl CommandPublisher for NullPublisher {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        _topic_id: &'a str,
        _payload: &'a JsonValue,
        _command_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn permit_join(&self, _seconds: u32) -> PublishFuture<'_, ()> {
        Box::pin(async { not_configured(Protocol::Zigbee) })
    }

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        _from: &'a str,
        _to: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        _external_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn commission(&self, _payload: JsonValue) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { not_configured(Protocol::Matter) })
    }

    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { Ok(json!({ "status": "ok" })) })
    }
}

/// A Command a [`RecordingPublisher`] was asked to publish.
#[derive(Debug, Clone, PartialEq)]
pub struct PublishedCommand {
    pub protocol: Protocol,
    pub topic_id: String,
    pub payload: JsonValue,
    pub command_id: String,
}

/// A [`CommandPublisher`] that records every Command it publishes, as an
/// adapter that took them would. A test scripts a Command's outcome: a
/// publish refused here ([`RecordingPublisher::refuse`]) ends `failed`
/// (`mqtt_error`); after that, a state report confirms it, the adapter
/// failing it fails it, and the ledger sweep leaves it `unconfirmed`.
/// Everything else behaves as [`NullPublisher`].
#[derive(Debug, Default)]
pub struct RecordingPublisher {
    published: std::sync::Mutex<Vec<PublishedCommand>>,
    refused: std::sync::Mutex<std::collections::HashSet<String>>,
}

impl RecordingPublisher {
    /// The Commands published so far, oldest first.
    pub fn published(&self) -> Vec<PublishedCommand> {
        self.published.lock().unwrap().clone()
    }

    /// Publishing `command_id` fails, as when MQTT is down.
    pub fn refuse(&self, command_id: &str) {
        self.refused.lock().unwrap().insert(command_id.to_string());
    }
}

impl CommandPublisher for RecordingPublisher {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        topic_id: &'a str,
        payload: &'a JsonValue,
        command_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move {
            if self.refused.lock().unwrap().contains(command_id) {
                return Err("the test refused this publish".to_string());
            }
            self.published.lock().unwrap().push(PublishedCommand {
                protocol,
                topic_id: topic_id.to_string(),
                payload: payload.clone(),
                command_id: command_id.to_string(),
            });
            Ok(())
        })
    }

    fn permit_join(&self, _seconds: u32) -> PublishFuture<'_, ()> {
        Box::pin(async { not_configured(Protocol::Zigbee) })
    }

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        _from: &'a str,
        _to: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        _external_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn commission(&self, _payload: JsonValue) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { not_configured(Protocol::Matter) })
    }

    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { Ok(json!({ "status": "ok" })) })
    }
}

/// An [`UpdaterControl`] whose socket is missing: unavailable, and never in
/// maintenance.
#[derive(Debug, Default)]
pub(crate) struct MissingUpdater;

impl UpdaterControl for MissingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
        if channel != "stable" && channel != "canary" {
            return Err(format!("unknown Release channel: {channel}"));
        }
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn maintenance_mode(&self) -> bool {
        false
    }

    fn open_link(
        &self,
        _client: &str,
        _offer: &str,
    ) -> Result<crate::updater_control::UpdaterLinkAnswer, String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }
}

/// A [`ServiceLogReader`] whose socket is missing: unavailable, as on a
/// Home without the Log reader installed.
#[derive(Debug, Default)]
pub(crate) struct MissingLogReader;

impl ServiceLogReader for MissingLogReader {
    fn snapshot(
        &self,
        _service: LoggedService,
        _since: Option<chrono::DateTime<chrono::Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogSnapshot> {
        Box::pin(async { Err(LogReaderFailure::Unavailable) })
    }

    fn tail(
        &self,
        _service: LoggedService,
        _since: Option<chrono::DateTime<chrono::Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogTail> {
        Box::pin(async { Err(LogReaderFailure::Unavailable) })
    }

    fn answers(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
        Box::pin(async { false })
    }
}

/// A History journal path no other test Home in this process shares.
fn test_journal_path() -> std::path::PathBuf {
    test_file(crate::config::HISTORY_JOURNAL_FILE)
}

/// A file no other test uses.
pub fn test_file(name: &str) -> std::path::PathBuf {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    std::env::temp_dir().join(format!("nemu-test-{}-{n}-{name}", std::process::id()))
}

/// The same Controller's monitor after Core restarts on `host`: what it
/// kept in memory starts over, and its Health trend journal stays.
pub fn system_restarted_on(
    system: &crate::system::SystemMonitor,
    host: Arc<dyn nemu_system::Host>,
) -> crate::system::SystemMonitor {
    system.restarted_on(host)
}

/// A host whose readings a test scripts. A reading left `None` is
/// unavailable, as a missing sensor or file is on a real host.
#[derive(Debug, Clone, Default)]
pub struct HostScript {
    pub memory: Option<nemu_system::Memory>,
    pub host_uptime: Option<std::time::Duration>,
    pub core_uptime: Option<std::time::Duration>,
    pub model: Option<nemu_system::HostModel>,
    pub temperature: Option<nemu_system::Celsius>,
    pub cpu: Option<nemu_system::CpuTimes>,
    pub disk: Option<nemu_system::FilesystemUsage>,
}

#[derive(Debug, Default)]
pub struct FakeHost(std::sync::Mutex<HostScript>);

impl FakeHost {
    pub fn new(script: HostScript) -> Self {
        Self(std::sync::Mutex::new(script))
    }

    pub fn update(&self, change: impl FnOnce(&mut HostScript)) {
        change(&mut self.0.lock().unwrap());
    }
}

impl nemu_system::Host for FakeHost {
    fn readings(&self) -> nemu_system::HostReadings {
        let script = self.0.lock().unwrap().clone();
        let missing = || nemu_system::Unavailable::Missing {
            path: "fake".into(),
        };
        nemu_system::HostReadings {
            memory: script.memory.ok_or_else(missing),
            host_uptime: script.host_uptime.ok_or_else(missing),
            core_uptime: script.core_uptime.ok_or_else(missing),
            model: script.model.ok_or_else(missing),
            temperature: script.temperature.ok_or(nemu_system::Unavailable::NoSensor),
            cpu: script.cpu.ok_or_else(missing),
        }
    }

    fn filesystem(
        &self,
        _path: &std::path::Path,
    ) -> Result<nemu_system::FilesystemUsage, nemu_system::Unavailable> {
        self.0
            .lock()
            .unwrap()
            .disk
            .ok_or(nemu_system::Unavailable::Missing {
                path: "fake".into(),
            })
    }
}

/// A [`Home`] over `pool` with the doubles above, a fresh Controller
/// identity named `controller_id`, no Account verifier, and the real host.
pub fn home(pool: DbPool, controller_id: &str) -> Home {
    home_on_host(
        pool,
        controller_id,
        Arc::new(nemu_system::HostReader::rooted_at("/")),
    )
}

/// [`home`] reading `host` instead of the real one.
pub fn home_on_host(pool: DbPool, controller_id: &str, host: Arc<dyn nemu_system::Host>) -> Home {
    Home {
        db: pool.clone(),
        history_query_pool: pool.clone(),
        history_query_slots: Arc::new(tokio::sync::Semaphore::new(1)),
        history_cursors: Arc::default(),
        registry: Arc::new(crate::devices::registry::DeviceRegistry::new()),
        state_cache: Arc::new(crate::devices::state_cache::StateCache::new()),
        capabilities: Arc::new(crate::capabilities::CapabilityService::new(
            pool.clone(),
            pool,
            crate::config::HomeConfig {
                history_journal_path: test_journal_path(),
                postgres_data_dir: None,
            },
            Arc::clone(&host),
        )),
        commands: Arc::new(NullPublisher),
        events: tokio::sync::broadcast::channel(8).0,
        command_outcomes: tokio::sync::broadcast::channel(64).0,
        command_dispatch_window: crate::ledger::dispatch_ttl(),
        health: Arc::new(HealthFlags::default()),
        system: Arc::new(crate::system::SystemMonitor::new(
            host,
            test_file(crate::config::HEALTH_TREND_JOURNAL_FILE),
        )),
        identity: Arc::new(ControllerIdentity {
            controller_id: controller_id.to_string(),
            name: "Test Home".to_string(),
            keypair: ControllerKeypair::generate(),
            encryption_key: ControllerEncryptionKey::generate(),
            identity_epoch: crate::identity::INITIAL_IDENTITY_EPOCH,
        }),
        updater: Arc::new(MissingUpdater),
        archiver: Arc::new(crate::archiver_control::MissingArchiver),
        backup_activity: Arc::default(),
        canary_convex: Arc::default(),
        trustworthy_time: Arc::default(),
        automations: Arc::default(),
        service_log: Arc::new(MissingLogReader),
        service_log_tail_slots: Arc::new(tokio::sync::Semaphore::new(
            crate::service_log::MAX_TAILS,
        )),
        pairing_runs: Arc::default(),
        revocations: Arc::default(),
        approvals: Arc::default(),
        backup_keys: Arc::default(),
        home_backups: Arc::default(),
        cloud_backups: Arc::default(),
        account_verifier: None,
    }
}

/// The isolated test database, and the lock tests hold while they own its
/// Membership and Access Client tables.
pub use nemu_db::{HOME_TABLES, test_pool, unreachable_pool};

/// Held by tests that sweep the Command ledger, since a sweep settles or
/// deletes every Command in the shared test database.
pub static COMMAND_LEDGER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn on_test_database(
    pool: &DbPool,
    run: impl FnOnce(&mut diesel::PgConnection) -> diesel::QueryResult<()> + Send + 'static,
) {
    pool.get()
        .await
        .expect("connect to the isolated test database")
        .interact(run)
        .await
        .expect("test database interaction")
        .expect("test database query");
}

/// Empties the Home's Memberships and Access Clients, with their replay
/// windows, stored outcomes and tombstones, and forgets the identity epoch.
pub async fn clear_memberships(pool: &DbPool) {
    use crate::db::schema::{access_clients, members, settings};
    use diesel::prelude::*;

    on_test_database(pool, |conn| {
        // Replay windows and stored outcomes go with their Access Clients.
        diesel::delete(access_clients::table).execute(conn)?;
        diesel::delete(members::table).execute(conn)?;
        // Deleting Access Clients tombstones them, and tests reuse key seeds.
        diesel::sql_query("TRUNCATE access_client_tombstones").execute(conn)?;
        diesel::delete(settings::table.find(crate::identity::IDENTITY_EPOCH_SETTING))
            .execute(conn)?;
        Ok(())
    })
    .await;
}

/// Empties the Home's Rooms, with the component placements that pin them.
pub async fn clear_rooms(pool: &DbPool) {
    use crate::db::schema::{component_rooms, rooms};
    use diesel::prelude::*;

    on_test_database(pool, |conn| {
        diesel::delete(component_rooms::table).execute(conn)?;
        diesel::delete(rooms::table).execute(conn)?;
        Ok(())
    })
    .await;
}

/// Empties the Health trend, as on a Controller that has recorded nothing.
pub async fn clear_health_trend(pool: &DbPool) {
    use crate::db::schema::{health_trend_samples, health_trend_service_events};
    use diesel::prelude::*;

    on_test_database(pool, |conn| {
        diesel::delete(health_trend_samples::table).execute(conn)?;
        diesel::delete(health_trend_service_events::table).execute(conn)?;
        Ok(())
    })
    .await;
}

/// Returns the Health trend to how it stood at `at`, as a rollback
/// returns PostgreSQL to the snapshot taken before an install.
pub async fn roll_back_health_trend(pool: &DbPool, at: chrono::DateTime<chrono::Utc>) {
    use crate::db::schema::{health_trend_samples, health_trend_service_events};
    use diesel::prelude::*;

    on_test_database(pool, move |conn| {
        diesel::delete(health_trend_samples::table.filter(health_trend_samples::sampled_at.gt(at)))
            .execute(conn)?;
        diesel::delete(
            health_trend_service_events::table
                .filter(health_trend_service_events::changed_at.gt(at)),
        )
        .execute(conn)?;
        Ok(())
    })
    .await;
}

/// Changes a Member's role behind the Controller's back, as another
/// Controller process sharing the database would.
pub async fn set_member_role(pool: &DbPool, user_id: &str, role: &str) {
    use crate::db::schema::members;
    use diesel::prelude::*;

    let (user_id, role) = (user_id.to_string(), role.to_string());
    on_test_database(pool, move |conn| {
        diesel::update(members::table.filter(members::user_id.eq(user_id)))
            .set(members::role.eq(role))
            .execute(conn)
            .map(|_| ())
    })
    .await;
}

/// Sets when an Access Client was last seen, as if its last request came
/// at `at`.
pub async fn set_access_client_last_seen(
    pool: &DbPool,
    access_client_id: uuid::Uuid,
    at: chrono::DateTime<chrono::Utc>,
) {
    use crate::db::schema::access_clients;
    use diesel::prelude::*;

    on_test_database(pool, move |conn| {
        diesel::update(access_clients::table.find(access_client_id))
            .set(access_clients::last_seen_at.eq(Some(at)))
            .execute(conn)
            .map(|_| ())
    })
    .await;
}

/// Asks for approval of a new Access Client, `label`, for `user_id`'s
/// Membership, as a request made over the Relay will. Returns the approval
/// ID.
pub async fn request_approval(home: &Home, user_id: &str, label: &str, seed: u8) -> String {
    try_request_approval(home, user_id, label, seed)
        .await
        .expect("the approval request is created")
        .approval_id
}

/// [`request_approval`], returning the created request or Core's refusal.
/// The new Access Client's keys come from `seed` as the Core fixture's
/// `new_keys` makes them.
pub async fn try_request_approval(
    home: &Home,
    user_id: &str,
    label: &str,
    seed: u8,
) -> crate::error::Result<crate::pairing::approvals::CreatedApproval> {
    let member = crate::pairing::members::find_member_by_user_id(&home.db, user_id)
        .await
        .expect("read the Membership")
        .expect("the Membership exists");
    let signing = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    crate::pairing::approvals::request(
        home,
        crate::pairing::approvals::NewApproval {
            member: &member,
            label,
            signing_key: signing.verifying_key().to_bytes(),
            encryption_key: crate::relay_crypto::hpke::public_key(&[seed.wrapping_add(100); 32]),
        },
    )
    .await
    .map_err(crate::error::Error::from)
}

/// Stores a full minute of readings at each of `at`, and a `wifi` status
/// change at each of `changes`, as the sampler would have.
pub async fn seed_health_trend(
    pool: &DbPool,
    at: Vec<chrono::DateTime<chrono::Utc>>,
    changes: Vec<chrono::DateTime<chrono::Utc>>,
) {
    use crate::db::schema::{health_trend_samples, health_trend_service_events};
    use crate::health_trend::TrendSample;
    use diesel::prelude::*;

    on_test_database(pool, move |conn| {
        let samples: Vec<TrendSample> = at
            .into_iter()
            .map(|sampled_at| TrendSample {
                sampled_at,
                cpu_percent: Some(12.345_678_901_234_567),
                cpu_temperature_celsius: Some(54.321_098_765_432_1),
                memory_used_bytes: Some(3_987_654_321),
                disk_used_bytes: Some(123_456_789_012),
            })
            .collect();
        for chunk in samples.chunks(1_000) {
            diesel::insert_into(health_trend_samples::table)
                .values(chunk)
                .execute(conn)?;
        }
        let events: Vec<_> = changes
            .into_iter()
            .map(|at| {
                (
                    health_trend_service_events::service.eq("wifi"),
                    health_trend_service_events::status.eq("degraded"),
                    health_trend_service_events::changed_at.eq(at),
                )
            })
            .collect();
        diesel::insert_into(health_trend_service_events::table)
            .values(&events)
            .execute(conn)?;
        Ok(())
    })
    .await;
}

/// Deletes an Access Client's row without announcing it, as a revocation
/// whose broadcast a listener missed.
pub async fn delete_access_client_quietly(pool: &DbPool, access_client_id: uuid::Uuid) {
    use crate::db::schema::access_clients;
    use diesel::prelude::*;

    on_test_database(pool, move |conn| {
        diesel::delete(access_clients::table.find(access_client_id))
            .execute(conn)
            .map(|_| ())
    })
    .await;
}

/// Announces `count` revocations of Access Clients nobody holds, enough to
/// overflow a revocation listener that isn't reading.
pub fn flood_revocations(home: &Home, count: usize) {
    for _ in 0..count {
        home.revocations.announce(uuid::Uuid::new_v4());
    }
}

/// Forgets the Home timezone and the Home location, so a test Home starts
/// with neither set.
pub async fn clear_home_timezone_and_location(pool: &DbPool) {
    use crate::db::schema::{home_location, home_timezone_periods};
    use diesel::prelude::*;

    on_test_database(pool, |conn| {
        diesel::delete(home_timezone_periods::table).execute(conn)?;
        diesel::delete(home_location::table).execute(conn)?;
        Ok(())
    })
    .await;
}

/// Deletes every Automation, with its runs, as on a Home that has none.
pub async fn clear_automations(pool: &DbPool) {
    use crate::db::schema::{automation_runs, automations};
    use diesel::prelude::*;

    on_test_database(pool, |conn| {
        diesel::delete(automation_runs::table).execute(conn)?;
        diesel::delete(automations::table).execute(conn)?;
        Ok(())
    })
    .await;
}

/// Records a run of the Automation, skipped as missed, so the Automation has
/// a last run.
pub async fn record_skipped_automation_run(pool: &DbPool, automation_id: uuid::Uuid) {
    record_skipped_automation_run_at(pool, automation_id, chrono::Utc::now()).await;
}

/// Records a run of the Automation due at `due_at`, skipped as missed.
pub async fn record_skipped_automation_run_at(
    pool: &DbPool,
    automation_id: uuid::Uuid,
    due_at: chrono::DateTime<chrono::Utc>,
) {
    use crate::db::schema::automation_runs as runs;
    use diesel::prelude::*;

    on_test_database(pool, move |conn| {
        diesel::insert_into(runs::table)
            .values((
                runs::id.eq(uuid::Uuid::new_v4()),
                runs::automation_id.eq(automation_id),
                runs::started_by.eq(serde_json::json!({
                    "kind": "trigger",
                    "triggerId": uuid::Uuid::new_v4(),
                    "triggerKind": "time",
                })),
                runs::due_at.eq(due_at),
                runs::result.eq("skipped"),
                runs::skip_reason.eq("missed"),
            ))
            .execute(conn)?;
        Ok(())
    })
    .await;
}

/// Has the Home keep `key` as its Recovery Key, as a First-Owner claim does.
pub async fn keep_recovery_key(home: &Home, key: &crate::relay_crypto::recovery_key::RecoveryKey) {
    let bytes = *key.as_bytes();
    let controller_id = home.identity.controller_id.clone();
    let conn = home.db.get().await.unwrap();
    conn.interact(move |conn| {
        crate::backup_key::transaction(conn, |conn| {
            crate::pairing::recovery_key::keep_on(
                conn,
                &controller_id,
                &crate::relay_crypto::recovery_key::RecoveryKey::from_bytes(bytes),
            )
        })
    })
    .await
    .unwrap()
    .unwrap();
}
