use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;

pub const DEFAULT_TTL: Duration = Duration::from_secs(5 * 60);
pub const LIVE_TTL: Duration = Duration::from_secs(15);

const KEY_ROOT: &str = "nemu:";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("the Home cache is unavailable: {0}")]
pub struct CacheFailure(pub String);

pub type CacheFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, CacheFailure>> + Send + 'a>>;

pub trait HomeCache: Send + Sync {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Vec<u8>>>;
    fn set<'a>(&'a self, key: &'a str, value: &'a [u8], ttl: Duration) -> CacheFuture<'a, ()>;
    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, ()>;
    fn delete_prefix<'a>(&'a self, prefix: &'a str) -> CacheFuture<'a, ()>;
    fn clear(&self) -> CacheFuture<'_, ()>;
    fn ping(&self) -> CacheFuture<'_, ()>;

    fn configured(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Namespace {
    Rooms,
    History,
    SystemStatus,
    HealthTrend,
    CloudBackupStatus,
    Members,
    AccessClients,
    Settings,
    HomeMeter,
    BackupKey,
    LocalBackups,
    Automations,
    AutomationRuns,
    AutomationAttention,
}

impl Namespace {
    fn name(self) -> &'static str {
        match self {
            Self::Rooms => "rooms",
            Self::History => "history",
            Self::SystemStatus => "system-status",
            Self::HealthTrend => "health-trend",
            Self::CloudBackupStatus => "cloud-backup-status",
            Self::Members => "members",
            Self::AccessClients => "access-clients",
            Self::Settings => "settings",
            Self::HomeMeter => "home-meter",
            Self::BackupKey => "backup-key",
            Self::LocalBackups => "local-backups",
            Self::Automations => "automations",
            Self::AutomationRuns => "automation-runs",
            Self::AutomationAttention => "automation-attention",
        }
    }

    fn ttl(self) -> Duration {
        match self {
            Self::Rooms => DEFAULT_TTL,
            Self::History => DEFAULT_TTL,
            Self::SystemStatus | Self::HealthTrend | Self::CloudBackupStatus => LIVE_TTL,
            Self::Members => DEFAULT_TTL,
            Self::AccessClients => DEFAULT_TTL,
            Self::Settings | Self::HomeMeter | Self::BackupKey => DEFAULT_TTL,
            Self::LocalBackups => DEFAULT_TTL,
            Self::Automations | Self::AutomationRuns | Self::AutomationAttention => DEFAULT_TTL,
        }
    }

    fn prefix(self) -> String {
        format!("{KEY_ROOT}{}:", self.name())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheKey {
    namespace: Namespace,
    key: String,
}

impl CacheKey {
    fn new(namespace: Namespace, name: &str) -> Self {
        Self {
            namespace,
            key: format!("{}{name}", namespace.prefix()),
        }
    }

    pub fn rooms() -> Self {
        Self::new(Namespace::Rooms, "all")
    }

    pub fn history(digest: &str) -> Self {
        Self::new(Namespace::History, digest)
    }

    pub fn system_status() -> Self {
        Self::new(Namespace::SystemStatus, "all")
    }

    pub fn health_trend() -> Self {
        Self::new(Namespace::HealthTrend, "all")
    }

    pub fn cloud_backup_status() -> Self {
        Self::new(Namespace::CloudBackupStatus, "all")
    }

    pub fn members() -> Self {
        Self::new(Namespace::Members, "all")
    }

    pub fn access_clients() -> Self {
        Self::new(Namespace::AccessClients, "all")
    }

    pub fn home_timezone() -> Self {
        Self::new(Namespace::Settings, "home-timezone")
    }

    pub fn home_location() -> Self {
        Self::new(Namespace::Settings, "home-location")
    }

    pub fn home_meter_designation() -> Self {
        Self::new(Namespace::HomeMeter, "designation")
    }

    pub fn backup_public_key() -> Self {
        Self::new(Namespace::BackupKey, "public")
    }

    pub fn matter_wifi() -> Self {
        Self::new(Namespace::Settings, "matter-wifi")
    }

    pub fn local_backups() -> Self {
        Self::new(Namespace::LocalBackups, "all")
    }

    pub fn automations() -> Self {
        Self::new(Namespace::Automations, "all")
    }

    pub fn automation(automation_id: uuid::Uuid) -> Self {
        Self::new(Namespace::Automations, &automation_id.to_string())
    }

    pub fn automation_runs(automation_id: uuid::Uuid, limit: i64, after: Option<&str>) -> Self {
        Self::new(
            Namespace::AutomationRuns,
            &format!("{automation_id}:{limit}:{}", after.unwrap_or("first")),
        )
    }

    pub fn automation_attention() -> Self {
        Self::new(Namespace::AutomationAttention, "all")
    }

    fn as_str(&self) -> &str {
        &self.key
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stale {
    Key(CacheKey),
    Namespace(Namespace),
    Scope(Namespace, String),
}

impl Stale {
    pub fn automation_runs(automation_id: uuid::Uuid) -> Self {
        Self::Scope(Namespace::AutomationRuns, automation_id.to_string())
    }
}

impl From<CacheKey> for Stale {
    fn from(key: CacheKey) -> Self {
        Self::Key(key)
    }
}

impl From<Namespace> for Stale {
    fn from(namespace: Namespace) -> Self {
        Self::Namespace(namespace)
    }
}

#[derive(Debug)]
struct Freshness {
    dirty: bool,
    generation: u64,
}

pub struct Cache {
    port: Arc<dyn HomeCache>,
    freshness: Mutex<Freshness>,
}

impl std::fmt::Debug for Cache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cache")
            .field("freshness", &self.freshness)
            .finish_non_exhaustive()
    }
}

impl Cache {
    pub fn new(port: Arc<dyn HomeCache>) -> Self {
        Self {
            port,
            freshness: Mutex::new(Freshness {
                dirty: true,
                generation: 0,
            }),
        }
    }

    fn freshness(&self) -> std::sync::MutexGuard<'_, Freshness> {
        self.freshness
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn generation(&self) -> u64 {
        self.freshness().generation
    }

    pub async fn get_or_load<T, E, F, Fut>(&self, key: &CacheKey, load: F) -> Result<T, E>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
    {
        let mut usable = self.ready().await;
        if usable {
            match self.port.get(key.as_str()).await {
                Ok(Some(bytes)) => {
                    if let Ok(value) = serde_json::from_slice(&bytes) {
                        return Ok(value);
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::debug!(%error, key = key.as_str(), "reading the Home cache failed");
                    usable = false;
                }
            }
        }
        let generation = self.generation();
        let value = load().await?;
        if usable && let Ok(bytes) = serde_json::to_vec(&value) {
            self.keep(key, &bytes, generation).await;
        }
        Ok(value)
    }

    async fn keep(&self, key: &CacheKey, bytes: &[u8], loaded_at: u64) {
        if self.generation() != loaded_at {
            return;
        }
        if let Err(error) = self
            .port
            .set(key.as_str(), bytes, key.namespace.ttl())
            .await
        {
            self.mark_dirty(&error);
            return;
        }
        if self.generation() != loaded_at
            && let Err(error) = self.port.delete(key.as_str()).await
        {
            self.mark_dirty(&error);
        }
    }

    pub async fn forget(&self, stale: impl Into<Stale>) {
        let dirty = {
            let mut freshness = self.freshness();
            freshness.generation += 1;
            freshness.dirty
        };
        if dirty {
            return;
        }
        let result = match stale.into() {
            Stale::Key(key) => self.port.delete(key.as_str()).await,
            Stale::Namespace(namespace) => self.port.delete_prefix(&namespace.prefix()).await,
            Stale::Scope(namespace, scope) => {
                let prefix = format!("{}{scope}:", namespace.prefix());
                self.port.delete_prefix(&prefix).await
            }
        };
        if let Err(error) = result {
            self.mark_dirty(&error);
        }
    }

    pub fn forget_everything(&self) {
        let mut freshness = self.freshness();
        freshness.generation += 1;
        freshness.dirty = true;
    }

    async fn ready(&self) -> bool {
        let generation = {
            let freshness = self.freshness();
            if !freshness.dirty {
                return true;
            }
            freshness.generation
        };
        if let Err(error) = self.port.clear().await {
            tracing::debug!(%error, "clearing the Home cache failed");
            return false;
        }
        let mut freshness = self.freshness();
        if freshness.generation == generation {
            freshness.dirty = false;
            tracing::info!("cleared the Home cache");
        }
        !freshness.dirty
    }

    pub async fn answers_if_configured(&self) -> Option<bool> {
        if !self.port.configured() {
            return None;
        }
        Some(self.port.ping().await.is_ok())
    }

    fn mark_dirty(&self, error: &CacheFailure) {
        tracing::warn!(%error, "the Home cache missed an invalidation; it is cleared once it answers");
        self.freshness().dirty = true;
    }
}

#[derive(Debug, Default)]
pub struct NoCache;

impl NoCache {
    fn unavailable<'a, T: Send + 'a>() -> CacheFuture<'a, T> {
        Box::pin(async { Err(CacheFailure("no Home cache is configured".to_string())) })
    }
}

impl HomeCache for NoCache {
    fn get<'a>(&'a self, _key: &'a str) -> CacheFuture<'a, Option<Vec<u8>>> {
        Self::unavailable()
    }

    fn set<'a>(&'a self, _key: &'a str, _value: &'a [u8], _ttl: Duration) -> CacheFuture<'a, ()> {
        Self::unavailable()
    }

    fn delete<'a>(&'a self, _key: &'a str) -> CacheFuture<'a, ()> {
        Self::unavailable()
    }

    fn delete_prefix<'a>(&'a self, _prefix: &'a str) -> CacheFuture<'a, ()> {
        Self::unavailable()
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Self::unavailable()
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        Self::unavailable()
    }

    fn configured(&self) -> bool {
        false
    }
}
