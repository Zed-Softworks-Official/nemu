use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use chrono::{DateTime, Duration, Utc};
use nemu_system::{CpuTimes, FilesystemUsage, Host, HostModel};
use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize};

use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::capabilities::history_budget::{self, free_space_floor};
use crate::error::Result;
use crate::health::check_db;
use crate::health_alerts::{HealthAlerts, Vitals, read_signals};
use crate::health_trend::{HostSample, LastChanges, TrendJournal, TrendRecorder};
use crate::host_time::HostTime;
use crate::pairing::members::active_membership;
use crate::restarter_control::{self, LatestRestart, RestartOutcome, ServiceRestarts};
use crate::state::Home;
use crate::updater_control::{self, ReleaseStatus, ZigbeeCoordinator};

pub(crate) const TEMPERATURE_WARNING_CELSIUS: f64 = 70.0;
const TEMPERATURE_CRITICAL_CELSIUS: f64 = 80.0;
pub(crate) const MEMORY_WARNING_PERCENT: u64 = 85;
const MEMORY_CRITICAL_PERCENT: u64 = 95;
pub(crate) const DISK_WARNING_PERCENT: u64 = 85;
const DISK_CRITICAL_PERCENT: u64 = 95;
pub(crate) const CPU_BUSY_PERCENT: f64 = 90.0;
const CPU_BUSY_SUSTAINED: Duration = Duration::minutes(5);
const CONVEX_DEGRADED_AFTER: Duration = Duration::minutes(5);
const CONVEX_DOWN_AFTER: Duration = Duration::minutes(15);
const RESTART_WINDOW: Duration = Duration::minutes(2);
const SAMPLER_EVERY: std::time::Duration = std::time::Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Unit {
    Percent,
    Celsius,
    Bytes,
    Seconds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Ok,
    Warning,
    Critical,
}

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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Level {
    Ok,
    Warning,
    Critical,
    Unavailable,
}

impl<T: Serialize> Serialize for Reading<T> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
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

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Reading<T> {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Wire<T> {
            value: Option<T>,
            unit: Unit,
            level: Level,
        }
        let Wire { value, unit, level } = Wire::deserialize(deserializer)?;
        let severity = match level {
            Level::Ok => Some(Severity::Ok),
            Level::Warning => Some(Severity::Warning),
            Level::Critical => Some(Severity::Critical),
            Level::Unavailable => None,
        };
        Ok(Self {
            measured: value.zip(severity),
            unit,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    Core,
    Postgresql,
    MqttBroker,
    Valkey,
    Zigbee,
    Matter,
    Wifi,
    Updater,
    LogReader,
    Archiver,
    Restarter,
    RelayLink,
    ConvexLink,
}

impl Service {
    const ALL: [Self; 13] = [
        Self::Core,
        Self::Postgresql,
        Self::MqttBroker,
        Self::Valkey,
        Self::Zigbee,
        Self::Matter,
        Self::Wifi,
        Self::Updater,
        Self::LogReader,
        Self::Archiver,
        Self::Restarter,
        Self::RelayLink,
        Self::ConvexLink,
    ];

    pub fn restarts_by_hand(self) -> bool {
        match self {
            Self::MqttBroker
            | Self::Valkey
            | Self::Zigbee
            | Self::Matter
            | Self::Updater
            | Self::LogReader
            | Self::Archiver => true,
            Self::Core
            | Self::Postgresql
            | Self::Wifi
            | Self::Restarter
            | Self::RelayLink
            | Self::ConvexLink => false,
        }
    }

    pub(crate) fn restarts_by_itself(self) -> bool {
        self.restarts_by_hand() || matches!(self, Self::Core | Self::Postgresql)
    }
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceReport {
    pub service: Service,
    pub status: ServiceStatus,
    pub level: Severity,
    pub since: DateTime<Utc>,
    pub restartable: bool,
    pub latest_restart: Option<LatestRestart>,
    pub gave_up: bool,
}

impl ServiceReport {
    pub(crate) fn new(service: Service, status: ServiceStatus, since: DateTime<Utc>) -> Self {
        Self {
            service,
            status,
            level: status.level(),
            since,
            restartable: status == ServiceStatus::Down && service.restarts_by_hand(),
            latest_restart: None,
            gave_up: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "name", rename_all = "camelCase")]
pub enum Hardware {
    Model(String),
    Architecture(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub platform_version: Option<String>,
    pub os_version: Option<String>,
    pub release_channel: Option<String>,
    pub core_uptime: Reading<u64>,
    pub host_uptime: Reading<u64>,
    pub controller_id: String,
    pub hardware: Option<Hardware>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub cpu: Reading<f64>,
    pub cpu_temperature: Reading<f64>,
    pub memory_used: Reading<u64>,
    pub memory_total: Reading<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatus {
    pub identity: Identity,
    pub host: HostStatus,
    pub storage: Storage,
    pub services: Vec<ServiceReport>,
    pub zigbee_coordinator: Option<ZigbeeCoordinator>,
    pub trustworthy_time: bool,
    pub replaced: bool,
}

impl SystemStatus {
    fn restarting(&self) -> bool {
        self.services.iter().any(|report| {
            report
                .latest_restart
                .as_ref()
                .is_some_and(|latest| latest.outcome == RestartOutcome::Running)
        })
    }
}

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

pub struct SystemMonitor {
    host: Arc<dyn Host>,
    started: Instant,
    pub alerts: HealthAlerts,
    offset: Mutex<Duration>,
    cpu: Mutex<CpuTracker>,
    services: Mutex<HashMap<Service, KnownService>>,
    gatherings: AtomicU64,
    trend: tokio::sync::Mutex<TrendRecorder>,
    last_convex_success: Mutex<Option<DateTime<Utc>>>,
    replaced: AtomicBool,
    last_release: Mutex<Option<ReportedRelease>>,
}

#[derive(Debug, Clone)]
struct ReportedRelease {
    platform_version: String,
    os_version: Option<String>,
    channel: String,
}

#[derive(Debug, Clone, Copy)]
struct Gathering {
    order: u64,
    at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy)]
struct KnownService {
    status: ServiceStatus,
    since: DateTime<Utc>,
    order: u64,
    watched_since: DateTime<Utc>,
    last_up: Option<DateTime<Utc>>,
    restart_without_recovery: Option<DateTime<Utc>>,
}

impl KnownService {
    fn first_seen(status: ServiceStatus, gathering: Gathering) -> Self {
        Self {
            status,
            since: gathering.at,
            order: gathering.order,
            watched_since: gathering.at,
            last_up: None,
            restart_without_recovery: None,
        }
    }

    fn judge(&mut self, latest: LatestRestart, now: DateTime<Utc>) -> LatestRestart {
        let window_ends = latest.started_at + RESTART_WINDOW;
        let failed = LatestRestart {
            outcome: RestartOutcome::Failed,
            finished_at: Some(window_ends),
            ..latest
        };
        let came_up = self.last_up.is_some_and(|at| at >= latest.started_at);
        if latest.outcome != RestartOutcome::Worked {
            latest
        } else if self.restart_without_recovery == Some(latest.started_at) {
            failed
        } else if self.status != ServiceStatus::Down || came_up {
            latest
        } else if now < window_ends {
            LatestRestart {
                outcome: RestartOutcome::Running,
                finished_at: None,
                ..latest
            }
        } else if self.watched_since <= latest.started_at {
            self.restart_without_recovery = Some(latest.started_at);
            failed
        } else {
            latest
        }
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

impl SystemMonitor {
    pub fn new(host: Arc<dyn Host>, trend_journal: PathBuf) -> Self {
        Self {
            host,
            started: Instant::now(),
            alerts: HealthAlerts::kept_at(trend_journal.with_extension("alerts")),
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
    ) -> Option<ReportedRelease> {
        let mut last = locked(&self.last_release);
        if let Ok(release) = release {
            *last = Some(ReportedRelease {
                platform_version: release.platform_version.clone(),
                os_version: release.os.as_ref().map(|os| os.os_version.clone()),
                channel: release.channel.clone(),
            });
        }
        last.clone()
    }

    pub fn host_time(&self) -> HostTime {
        HostTime::read(self.host.as_ref(), self.now())
    }

    pub fn record_convex_success(&self) {
        *locked(&self.last_convex_success) = Some(self.now());
    }

    pub fn record_controller_replaced(&self) {
        self.replaced.store(true, Ordering::Relaxed);
    }

    pub fn controller_replaced(&self) -> bool {
        self.replaced.load(Ordering::Relaxed)
    }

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

    fn running_for(&self) -> std::time::Duration {
        self.started.elapsed() + locked(&self.offset).to_std().unwrap_or_default()
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn advance(&self, by: Duration) {
        *locked(&self.offset) += by;
    }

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
                let first_seen = KnownService::first_seen(
                    status,
                    Gathering {
                        order,
                        at: self.now(),
                    },
                );
                let seen = seen.copied().unwrap_or(first_seen);
                known.insert(service, KnownService { since, ..seen });
            }
        }
    }

    fn start_gathering(&self) -> Gathering {
        Gathering {
            order: self.gatherings.fetch_add(1, Ordering::Relaxed) + 1,
            at: self.now(),
        }
    }

    fn with_restarts(
        &self,
        report: ServiceReport,
        restarts: Option<ServiceRestarts>,
        now: DateTime<Utc>,
    ) -> ServiceReport {
        let Some(ServiceRestarts { latest, gave_up }) = restarts else {
            return report;
        };
        let judged = locked(&self.services)
            .get_mut(&report.service)
            .map_or(latest, |known| known.judge(latest, now));
        ServiceReport {
            latest_restart: Some(judged),
            gave_up,
            ..report
        }
    }

    fn observe_services(
        &self,
        statuses: Vec<(Service, ServiceStatus)>,
        gathering: Gathering,
    ) -> Vec<ServiceReport> {
        let mut known = locked(&self.services);
        statuses
            .into_iter()
            .map(|(service, status)| {
                let entry = known
                    .entry(service)
                    .or_insert(KnownService::first_seen(status, gathering));
                if status == ServiceStatus::Up {
                    entry.last_up = entry.last_up.max(Some(gathering.at));
                }
                if gathering.order > entry.order {
                    entry.order = gathering.order;
                    if entry.status != status {
                        entry.status = status;
                        entry.since = gathering.at;
                    }
                }
                let KnownService { status, since, .. } = *entry;
                ServiceReport::new(service, status, since)
            })
            .collect()
    }
}

async fn service_status(
    home: &Home,
    service: Service,
    updater_answers: impl Future<Output = bool>,
) -> Option<ServiceStatus> {
    let health = &home.health;
    let up = match service {
        Service::Core => true,
        Service::Postgresql => check_db(home).await,
        Service::MqttBroker => health.mqtt(),
        Service::Valkey => home.cache.answers_if_configured().await?,
        Service::Zigbee => health.zigbee(),
        Service::Matter => health.matter(),
        Service::Wifi => health.wifi()?,
        Service::Updater => updater_answers.await,
        Service::LogReader => home.service_log.answers().await,
        Service::Archiver => crate::archiver_control::answers(&home.archiver).await,
        Service::Restarter => restarter_control::answers(&home.restarter).await,
        Service::RelayLink => health.relay_link()?,
        Service::ConvexLink => return home.system.convex_link(health.relay_link()),
    };
    Some(ServiceStatus::from_flag(up))
}

pub(crate) async fn is_down(home: &Home, service: Service) -> bool {
    let updater_answers = async { updater_control::check_status(&home.updater).await.is_ok() };
    service_status(home, service, updater_answers).await == Some(ServiceStatus::Down)
}

async fn service_statuses(
    home: &Home,
    release: &std::result::Result<ReleaseStatus, String>,
) -> Vec<(Service, ServiceStatus)> {
    let mut statuses = Vec::with_capacity(Service::ALL.len());
    for service in Service::ALL {
        if let Some(status) = service_status(home, service, async { release.is_ok() }).await {
            statuses.push((service, status));
        }
    }
    statuses
}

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
    let release = updater_control::check_status(&home.updater).await;
    if let Ok(status) = &release {
        home.canary_convex.follow(Ok(status)).await;
    }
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
    let disk = home.capabilities.postgres_data_dir().usage().ok();
    let vitals = Vitals {
        cpu: cpu.measured,
        temperature: readings.temperature.ok().map(|celsius| celsius.0),
        memory: readings.memory.ok(),
        disk,
        disk_floor: disk.map_or(0, |disk| free_space_floor(disk.total_bytes, 0)),
    };
    let signals = read_signals(home, vitals, &services, now).await;
    monitor.alerts.observe(signals, monitor.running_for());
    let host = HostSample {
        cpu_percent: cpu.value(),
        cpu_temperature_celsius: vitals.temperature,
        memory_used_bytes: vitals.memory.map(|memory| memory.used_bytes),
        disk_used_bytes: disk.map(|disk| disk.used_bytes),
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
    active_membership(auth)?;
    let status = home
        .cache
        .get_or_load(&CacheKey::system_status(), || gather_system_status(home))
        .await?;
    if status.restarting() {
        home.cache.forget(CacheKey::system_status()).await;
    }
    Ok(status)
}

async fn gather_system_status(home: &Home) -> Result<SystemStatus> {
    let monitor = &home.system;
    let gathering = monitor.start_gathering();
    let release = updater_control::check_status(&home.updater).await;
    if let Ok(status) = &release {
        home.canary_convex.follow(Ok(status)).await;
    }
    let zigbee_coordinator = match &release {
        Ok(_) => updater_control::check_zigbee_coordinator(&home.updater).await,
        Err(_) => None,
    };
    let statuses = service_statuses(home, &release).await;
    let mut restarts = if statuses.contains(&(Service::Restarter, ServiceStatus::Up)) {
        restarter_control::service_restarts(&home.restarter).await
    } else {
        HashMap::new()
    };
    let now = monitor.now();
    let services = monitor
        .observe_services(statuses, gathering)
        .into_iter()
        .map(|report| {
            let restarts = restarts.remove(&report.service);
            monitor.with_restarts(report, restarts, now)
        })
        .collect();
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
            platform_version: release
                .as_ref()
                .map(|release| release.platform_version.clone()),
            os_version: release
                .as_ref()
                .and_then(|release| release.os_version.clone()),
            release_channel: release.map(|release| release.channel),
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
        zigbee_coordinator,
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

pub(crate) fn temperature_level(celsius: f64) -> Severity {
    if celsius >= TEMPERATURE_CRITICAL_CELSIUS {
        Severity::Critical
    } else if celsius >= TEMPERATURE_WARNING_CELSIUS {
        Severity::Warning
    } else {
        Severity::Ok
    }
}

pub(crate) fn share_level(part: u64, whole: u64, warning: u64, critical: u64) -> Severity {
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

pub(crate) fn memory_level(used: u64, total: u64) -> Severity {
    share_level(used, total, MEMORY_WARNING_PERCENT, MEMORY_CRITICAL_PERCENT)
}

pub(crate) fn disk_level(disk: FilesystemUsage, floor: u64) -> Severity {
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
