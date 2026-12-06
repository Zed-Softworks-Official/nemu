//! The System status read: the Controller's own health as every Membership
//! sees it (amended ADR-0006). LAN and Relay both call [`read_system_status`].

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{DateTime, Duration, Utc};
use nemu_system::{CpuTimes, FilesystemUsage, Host, HostModel};
use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize};

use crate::caller::AuthenticatedClient;
use crate::capabilities::history_budget::{self, free_space_floor};
use crate::error::Result;
use crate::health::check_db;
use crate::health_trend::{HostSample, LastChanges, TrendJournal, TrendRecorder};
use crate::pairing::members::active_membership;
use crate::state::Home;
use crate::updater_control::ReleaseStatus;

const TEMPERATURE_WARNING_CELSIUS: f64 = 70.0;
const TEMPERATURE_CRITICAL_CELSIUS: f64 = 80.0;
const MEMORY_WARNING_PERCENT: u64 = 85;
const MEMORY_CRITICAL_PERCENT: u64 = 95;
const DISK_WARNING_PERCENT: u64 = 85;
const DISK_CRITICAL_PERCENT: u64 = 95;
const CPU_BUSY_PERCENT: f64 = 90.0;
const CPU_BUSY_SUSTAINED: Duration = Duration::minutes(5);
/// The Controller session lasts an hour, but while Convex is reachable the
/// Relay subscription or its reconnects reach Convex far more often.
const CONVEX_DEGRADED_AFTER: Duration = Duration::minutes(5);
const CONVEX_DOWN_AFTER: Duration = Duration::minutes(15);
const SAMPLER_EVERY: std::time::Duration = std::time::Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Unit {
    Percent,
    Celsius,
    Bytes,
    Seconds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Ok,
    Warning,
    Critical,
}

/// One numeric reading: its value and level, or unavailable, never 0.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Reading<T> {
    measured: Option<(T, Severity)>,
    unit: Unit,
}

impl<T: Copy> Reading<T> {
    fn value(&self) -> Option<T> {
        self.measured.map(|(value, _)| value)
    }
}

impl<T> Reading<T> {
    fn measured(value: T, unit: Unit, level: Severity) -> Self {
        Self {
            measured: Some((value, level)),
            unit,
        }
    }

    fn unavailable(unit: Unit) -> Self {
        Self {
            measured: None,
            unit,
        }
    }

    fn from_option(value: Option<T>, unit: Unit, level: impl FnOnce(&T) -> Severity) -> Self {
        match value {
            Some(value) => {
                let level = level(&value);
                Self::measured(value, unit, level)
            }
            None => Self::unavailable(unit),
        }
    }
}

impl<T: Serialize> Serialize for Reading<T> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        enum Level {
            Ok,
            Warning,
            Critical,
            Unavailable,
        }
        let (value, level) = match &self.measured {
            Some((value, Severity::Ok)) => (Some(value), Level::Ok),
            Some((value, Severity::Warning)) => (Some(value), Level::Warning),
            Some((value, Severity::Critical)) => (Some(value), Level::Critical),
            None => (None, Level::Unavailable),
        };
        let mut reading = serializer.serialize_struct("Reading", 3)?;
        reading.serialize_field("value", &value)?;
        reading.serialize_field("unit", &self.unit)?;
        reading.serialize_field("level", &level)?;
        reading.end()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    Core,
    Postgresql,
    MqttBroker,
    Zigbee,
    Matter,
    Wifi,
    Updater,
    LogReader,
    Archiver,
    RelayLink,
    ConvexLink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ServiceStatus {
    Up,
    Degraded,
    Down,
}

impl ServiceStatus {
    fn from_flag(up: bool) -> Self {
        if up { Self::Up } else { Self::Down }
    }

    fn level(self) -> Severity {
        match self {
            Self::Up => Severity::Ok,
            Self::Degraded => Severity::Warning,
            Self::Down => Severity::Critical,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceReport {
    pub service: Service,
    pub status: ServiceStatus,
    pub level: Severity,
    /// When the status last changed.
    pub since: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "name", rename_all = "camelCase")]
pub enum Hardware {
    Model(String),
    Architecture(String),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub platform_version: Option<String>,
    pub release_channel: Option<String>,
    pub core_uptime: Reading<u64>,
    pub host_uptime: Reading<u64>,
    pub controller_id: String,
    pub hardware: Option<Hardware>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub cpu: Reading<f64>,
    pub cpu_temperature: Reading<f64>,
    pub memory_used: Reading<u64>,
    pub memory_total: Reading<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub disk_total: Reading<u64>,
    pub disk_used: Reading<u64>,
    pub disk_free: Reading<u64>,
    pub database_size: Reading<u64>,
    pub history_usage: Reading<u64>,
    pub history_budget: Reading<u64>,
    pub free_space_floor: Reading<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatus {
    pub identity: Identity,
    pub host: HostStatus,
    pub storage: Storage,
    pub services: Vec<ServiceReport>,
    /// Whether the Controller clock is trustworthy (ADR-0048). Time
    /// triggers pause while it isn't.
    pub trustworthy_time: bool,
    /// A restore put this Home on another Controller, which retired this
    /// one (NEM-147): Convex refuses it, so it no longer calls Convex.
    pub replaced: bool,
}

/// The CPU busy share between the last two samples, and since when it has
/// stayed above [`CPU_BUSY_PERCENT`].
#[derive(Debug, Default)]
struct CpuTracker {
    last: Option<(CpuTimes, DateTime<Utc>)>,
    percent: Option<f64>,
    busy_since: Option<DateTime<Utc>>,
}

impl CpuTracker {
    fn observe(&mut self, sample: Option<CpuTimes>, now: DateTime<Utc>) {
        let Some(times) = sample else {
            *self = Self::default();
            return;
        };
        if let Some((earlier, earlier_at)) = self.last
            && let Some(percent) = times.busy_percent_since(&earlier)
        {
            self.percent = Some(percent);
            self.busy_since =
                (percent > CPU_BUSY_PERCENT).then(|| self.busy_since.unwrap_or(earlier_at));
        }
        self.last = Some((times, now));
    }

    fn reading(&self, now: DateTime<Utc>) -> Reading<f64> {
        let sustained = self
            .busy_since
            .is_some_and(|since| now - since >= CPU_BUSY_SUSTAINED);
        Reading::from_option(self.percent, Unit::Percent, |_| {
            if sustained {
                Severity::Warning
            } else {
                Severity::Ok
            }
        })
    }
}

/// Reads the host and keeps what one read can't tell: CPU use between
/// samples and when each service last changed. Memory only.
pub struct SystemMonitor {
    host: Arc<dyn Host>,
    /// Added to the wall clock. Tests move time forward with it.
    offset: Mutex<Duration>,
    cpu: Mutex<CpuTracker>,
    services: Mutex<HashMap<Service, KnownService>>,
    gatherings: AtomicU64,
    trend: tokio::sync::Mutex<TrendRecorder>,
    last_convex_success: Mutex<Option<DateTime<Utc>>>,
    /// Convex refused this Controller as one a restore retired.
    replaced: AtomicBool,
    /// The Platform version and Release channel the Updater last reported,
    /// so the identity block keeps them while the Updater is down.
    last_release: Mutex<Option<(String, String)>>,
}

/// When a read of the services started: `order` says which of two reads
/// is newer, whatever the wall clock did; `at` is only the `since` it gives.
#[derive(Debug, Clone, Copy)]
struct Gathering {
    order: u64,
    at: DateTime<Utc>,
}

/// A service's status, when it changed, and the read that saw the change.
/// A status seeded from the Health trend has order 0, so any read replaces it.
#[derive(Debug, Clone, Copy)]
struct KnownService {
    status: ServiceStatus,
    since: DateTime<Utc>,
    order: u64,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

impl SystemMonitor {
    /// `trend_journal` is where the Health trend's journal lives.
    pub fn new(host: Arc<dyn Host>, trend_journal: PathBuf) -> Self {
        Self {
            host,
            offset: Mutex::new(Duration::zero()),
            cpu: Mutex::default(),
            services: Mutex::default(),
            gatherings: AtomicU64::new(0),
            trend: tokio::sync::Mutex::new(TrendRecorder::new(TrendJournal::new(trend_journal))),
            last_convex_success: Mutex::default(),
            replaced: AtomicBool::new(false),
            last_release: Mutex::default(),
        }
    }

    fn remember_release(
        &self,
        release: &std::result::Result<ReleaseStatus, String>,
    ) -> Option<(String, String)> {
        let mut last = locked(&self.last_release);
        if let Ok(release) = release {
            *last = Some((release.platform_version.clone(), release.channel.clone()));
        }
        last.clone()
    }

    /// Notes a successful Convex call: a Controller session issued or
    /// renewed, or a Convex endpoint that answered with success.
    pub fn record_convex_success(&self) {
        *locked(&self.last_convex_success) = Some(self.now());
    }

    /// Notes that Convex refused this Controller as one a restore retired
    /// (NEM-147): another Controller now runs this Home.
    pub fn record_controller_replaced(&self) {
        self.replaced.store(true, Ordering::Relaxed);
    }

    /// Whether Convex refused this Controller as one a restore retired.
    pub fn controller_replaced(&self) -> bool {
        self.replaced.load(Ordering::Relaxed)
    }

    /// The Convex link, measured passively: the Controller sends Convex no
    /// probes. A live Relay subscription is a Convex call still answering.
    /// `None` while Convex has never answered and no Relay is configured.
    /// Down for good once Convex refused this Controller as replaced.
    pub fn convex_link(&self, relay_link: Option<bool>) -> Option<ServiceStatus> {
        if self.controller_replaced() {
            return Some(ServiceStatus::Down);
        }
        if relay_link == Some(true) {
            return Some(ServiceStatus::Up);
        }
        let now = self.now();
        match *locked(&self.last_convex_success) {
            Some(at) if now - at < CONVEX_DEGRADED_AFTER => Some(ServiceStatus::Up),
            Some(at) if now - at < CONVEX_DOWN_AFTER => Some(ServiceStatus::Degraded),
            Some(_) => Some(ServiceStatus::Down),
            None => relay_link.map(|_| ServiceStatus::Down),
        }
    }

    pub fn now(&self) -> DateTime<Utc> {
        Utc::now() + *locked(&self.offset)
    }

    /// Moves this Controller's System status clock forward.
    #[cfg(any(test, feature = "test-support"))]
    pub fn advance(&self, by: Duration) {
        *locked(&self.offset) += by;
    }

    /// A service whose status is still the one last recorded keeps the
    /// time it last changed, across Core restarts.
    /// This Controller's monitor after Core restarts on `host`: what it
    /// kept in memory starts over, and its Health trend journal stays.
    #[cfg(any(test, feature = "test-support"))]
    pub fn restarted_on(&self, host: Arc<dyn Host>) -> Self {
        let trend = self.trend.try_lock().expect("no tick is running");
        Self::new(host, trend.journal_path().to_path_buf())
    }

    fn seed_services(&self, latest: LastChanges) {
        let mut known = locked(&self.services);
        for (service, (status, since)) in latest {
            let seen = known.get(&service);
            if seen.is_none_or(|seen| seen.status == status) {
                let order = seen.map_or(0, |seen| seen.order);
                known.insert(
                    service,
                    KnownService {
                        status,
                        since,
                        order,
                    },
                );
            }
        }
    }

    /// Taken before reading the services.
    fn start_gathering(&self) -> Gathering {
        Gathering {
            order: self.gatherings.fetch_add(1, Ordering::Relaxed) + 1,
            at: self.now(),
        }
    }

    /// Statuses read since `gathering` started. A read older than a change
    /// already recorded leaves that change, and reports it.
    fn observe_services(
        &self,
        statuses: Vec<(Service, ServiceStatus)>,
        gathering: Gathering,
    ) -> Vec<ServiceReport> {
        let mut known = locked(&self.services);
        statuses
            .into_iter()
            .map(|(service, status)| {
                let changed = KnownService {
                    status,
                    since: gathering.at,
                    order: gathering.order,
                };
                let entry = known.entry(service).or_insert(changed);
                if gathering.order > entry.order {
                    if entry.status == status {
                        entry.order = gathering.order;
                    } else {
                        *entry = changed;
                    }
                }
                let KnownService { status, since, .. } = *entry;
                ServiceReport {
                    service,
                    status,
                    level: status.level(),
                    since,
                }
            })
            .collect()
    }
}

/// A service whose source has never reported is left out.
async fn service_statuses(
    home: &Home,
    release: &std::result::Result<ReleaseStatus, String>,
) -> Vec<(Service, ServiceStatus)> {
    let flag = ServiceStatus::from_flag;
    let health = &home.health;
    [
        (Service::Core, Some(ServiceStatus::Up)),
        (Service::Postgresql, Some(flag(check_db(home).await))),
        (Service::MqttBroker, Some(flag(health.mqtt()))),
        (Service::Zigbee, Some(flag(health.zigbee()))),
        (Service::Matter, Some(flag(health.matter()))),
        (Service::Wifi, health.wifi().map(flag)),
        (Service::Updater, Some(flag(release.is_ok()))),
        (
            Service::LogReader,
            Some(flag(home.service_log.answers().await)),
        ),
        (Service::Archiver, Some(flag(archiver_answers(home).await))),
        (Service::RelayLink, health.relay_link().map(flag)),
        (
            Service::ConvexLink,
            home.system.convex_link(health.relay_link()),
        ),
    ]
    .into_iter()
    .filter_map(|(service, status)| Some((service, status?)))
    .collect()
}

/// The Archiver's calls block, so its ping runs off the runtime.
async fn archiver_answers(home: &Home) -> bool {
    let archiver = std::sync::Arc::clone(&home.archiver);
    tokio::task::spawn_blocking(move || archiver.answers())
        .await
        .unwrap_or(false)
}

/// One pass of Core's sampler: the only CPU sample, so the sustained-CPU
/// rule holds whoever reads; each service's `since`; and the Health trend.
pub async fn tick(home: &Home) {
    let monitor = &home.system;
    let mut trend = monitor.trend.lock().await;
    match trend.start(&home.db).await {
        Ok(Some(latest)) => monitor.seed_services(latest),
        Ok(None) => {}
        Err(error) => tracing::warn!(error = %error.message, "could not read the Health trend"),
    }
    if home.health.relay_link() == Some(true) {
        monitor.record_convex_success();
    }
    let gathering = monitor.start_gathering();
    let release = home.updater.status_check();
    monitor.remember_release(&release);
    let statuses = service_statuses(home, &release).await;
    let readings = monitor.host.readings();
    let now = monitor.now();
    let cpu = {
        let mut cpu = locked(&monitor.cpu);
        cpu.observe(readings.cpu.ok(), now);
        cpu.reading(now)
    };
    let services = monitor.observe_services(statuses, gathering);
    let host = HostSample {
        cpu_percent: cpu.value(),
        cpu_temperature_celsius: readings.temperature.ok().map(|celsius| celsius.0),
        memory_used_bytes: readings.memory.ok().map(|memory| memory.used_bytes),
        disk_used_bytes: home
            .capabilities
            .postgres_data_dir()
            .usage()
            .ok()
            .map(|disk| disk.used_bytes),
    };
    if let Err(error) = trend.record(&home.db, now, host, &services).await {
        tracing::warn!(error = %error.message, "could not keep the Health trend");
    }
}

pub fn spawn_sampler(home: Home) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(SAMPLER_EVERY);
        loop {
            interval.tick().await;
            tick(&home).await;
        }
    });
}

pub async fn read_system_status(home: &Home, auth: &AuthenticatedClient) -> Result<SystemStatus> {
    active_membership(&home.db, auth).await?;
    let monitor = &home.system;
    let gathering = monitor.start_gathering();
    let release = home.updater.status_check();
    if let Ok(status) = &release {
        home.canary_convex.follow(Ok(status)).await;
    }
    let statuses = service_statuses(home, &release).await;
    let now = monitor.now();
    let services = monitor.observe_services(statuses, gathering);
    let cpu = locked(&monitor.cpu).reading(now);
    let release = monitor.remember_release(&release);
    let readings = monitor.host.readings();
    let disk = home.capabilities.postgres_data_dir().usage().ok();
    let history = history_budget::load_snapshot(home)
        .await
        .ok()
        .map(|snapshot| snapshot.view());
    let history_usage = match &history {
        Some(view) => Some(view.usage_bytes),
        None => history_budget::history_usage(home).await.ok(),
    };
    let memory = readings.memory.ok();
    Ok(SystemStatus {
        identity: Identity {
            platform_version: release.as_ref().map(|(version, _)| version.clone()),
            release_channel: release.map(|(_, channel)| channel),
            core_uptime: seconds(readings.core_uptime.ok()),
            host_uptime: seconds(readings.host_uptime.ok()),
            controller_id: home.identity.controller_id.clone(),
            hardware: readings.model.ok().map(|model| match model {
                HostModel::Model(name) => Hardware::Model(name),
                HostModel::Architecture(name) => Hardware::Architecture(name),
            }),
        },
        host: HostStatus {
            cpu,
            cpu_temperature: Reading::from_option(
                readings.temperature.ok().map(|celsius| celsius.0),
                Unit::Celsius,
                |&celsius| temperature_level(celsius),
            ),
            memory_used: Reading::from_option(
                memory.map(|memory| memory.used_bytes),
                Unit::Bytes,
                |&used| memory.map_or(Severity::Ok, |m| memory_level(used, m.total_bytes)),
            ),
            memory_total: bytes(memory.map(|memory| memory.total_bytes)),
        },
        storage: storage(
            disk,
            history_budget::database_size_bytes(home).await.ok(),
            history_usage,
            history.map(|view| view.budget_bytes),
        ),
        services,
        trustworthy_time: home.trustworthy_time.is_trustworthy(),
        replaced: monitor.controller_replaced(),
    })
}

fn storage(
    disk: Option<FilesystemUsage>,
    database_size: Option<u64>,
    history_usage: Option<u64>,
    history_budget: Option<u64>,
) -> Storage {
    let floor = disk.map(|disk| free_space_floor(disk.total_bytes, 0));
    let level = disk.map_or(Severity::Ok, |disk| disk_level(disk, floor.unwrap_or(0)));
    Storage {
        disk_total: bytes(disk.map(|disk| disk.total_bytes)),
        disk_used: Reading::from_option(disk.map(|disk| disk.used_bytes), Unit::Bytes, |_| level),
        disk_free: Reading::from_option(disk.map(|disk| disk.free_bytes), Unit::Bytes, |_| level),
        database_size: bytes(database_size),
        history_usage: bytes(history_usage),
        history_budget: bytes(history_budget),
        free_space_floor: bytes(floor),
    }
}

fn bytes(value: Option<u64>) -> Reading<u64> {
    Reading::from_option(value, Unit::Bytes, |_| Severity::Ok)
}

fn seconds(value: Option<std::time::Duration>) -> Reading<u64> {
    Reading::from_option(value.map(|d| d.as_secs()), Unit::Seconds, |_| Severity::Ok)
}

fn temperature_level(celsius: f64) -> Severity {
    if celsius >= TEMPERATURE_CRITICAL_CELSIUS {
        Severity::Critical
    } else if celsius >= TEMPERATURE_WARNING_CELSIUS {
        Severity::Warning
    } else {
        Severity::Ok
    }
}

/// `part / whole` against percent thresholds, in exact integer arithmetic.
fn share_level(part: u64, whole: u64, warning: u64, critical: u64) -> Severity {
    let at_least = |percent: u64| u128::from(part) * 100 >= u128::from(whole) * u128::from(percent);
    if whole == 0 {
        Severity::Ok
    } else if at_least(critical) {
        Severity::Critical
    } else if at_least(warning) {
        Severity::Warning
    } else {
        Severity::Ok
    }
}

fn memory_level(used: u64, total: u64) -> Severity {
    share_level(used, total, MEMORY_WARNING_PERCENT, MEMORY_CRITICAL_PERCENT)
}

fn disk_level(disk: FilesystemUsage, floor: u64) -> Severity {
    if history_budget::admission_blocked(disk.free_bytes, floor) {
        return Severity::Critical;
    }
    share_level(
        disk.used_bytes,
        disk.total_bytes,
        DISK_WARNING_PERCENT,
        DISK_CRITICAL_PERCENT,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::FakeHost;

    #[test]
    fn a_snapshot_gathered_before_a_newer_one_does_not_overwrite_it() {
        let monitor = SystemMonitor::new(Arc::new(FakeHost::default()), PathBuf::new());
        let oldest = monitor.start_gathering();
        let older = monitor.start_gathering();
        let newer = monitor.start_gathering();
        monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Down)], oldest);
        monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Up)], newer);

        let reports = monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Down)], older);

        assert_eq!(reports[0].status, ServiceStatus::Up);
        assert_eq!(reports[0].since, newer.at);
    }

    #[test]
    fn an_older_read_does_not_override_a_newer_read_that_agreed() {
        let monitor = SystemMonitor::new(Arc::new(FakeHost::default()), PathBuf::new());
        let first = monitor.start_gathering();
        monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Up)], first);
        let older = monitor.start_gathering();
        let newer = monitor.start_gathering();
        monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Up)], newer);

        let reports = monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Down)], older);

        assert_eq!(reports[0].status, ServiceStatus::Up);
        assert_eq!(reports[0].since, first.at);
    }

    #[test]
    fn a_status_seeded_with_a_future_change_still_takes_a_live_change() {
        let monitor = SystemMonitor::new(Arc::new(FakeHost::default()), PathBuf::new());
        let ahead = monitor.now() + Duration::hours(1);
        monitor.seed_services(HashMap::from([(
            Service::Zigbee,
            (ServiceStatus::Up, ahead),
        )]));
        let gathering = monitor.start_gathering();

        let reports =
            monitor.observe_services(vec![(Service::Zigbee, ServiceStatus::Down)], gathering);

        assert_eq!(reports[0].status, ServiceStatus::Down);
        assert_eq!(reports[0].since, gathering.at);
    }
}
