//! The only place Core reads its environment. Each crate gets a plain
//! config struct built from it.

use std::env;
use std::path::PathBuf;

use nemu_home::config::{HEALTH_TREND_JOURNAL_FILE, HISTORY_JOURNAL_FILE, HomeConfig};
use nemu_home::devices::Protocol;
use nemu_mqtt::{BridgeConfig, MqttConfig};

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub listen_addr: String,
    pub mqtt_host: String,
    pub mqtt_port: u16,
    pub mqtt_client_id: String,
    pub bridges: Vec<BridgeConfig>,
    pub convex_site_url: Option<String>,
    /// Clerk's issuer (Frontend API URL) for verifying Account proofs during
    /// pairing (NEM-161). The same value as Convex's `CLERK_JWT_ISSUER_DOMAIN`.
    pub clerk_issuer: Option<String>,
    pub controller_name: String,
    /// The host Updater's control socket (ADR-0033).
    pub updater_socket: PathBuf,
    /// The host Log reader's socket (ADR-0042).
    pub log_reader_socket: PathBuf,
    /// The host Archiver's socket (ADR-0049).
    pub archiver_socket: PathBuf,
    /// `NEMU_HOST_FIRMWARE`: the host's `/sys/firmware`, mounted where
    /// Docker doesn't mask it, for the device-tree model.
    pub host_firmware: Option<PathBuf>,
    /// `NEMU_CONVEX_URL`: overrides the Convex cloud URL derived from the
    /// site URL. Read as set, even when empty; the Relay ignores an unusable
    /// value with a warning.
    pub convex_url_override: Option<String>,
    /// Where the Health trend journal lives: outside every Rollback snapshot
    /// tree and the Home backup.
    pub health_trend_journal_path: PathBuf,
    pub home: HomeConfig,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            database_url: env::var("DATABASE_URL")
                .unwrap_or_else(|_| "postgres://nemu:nemu@localhost:5432/nemu".to_string()),
            listen_addr: env::var("NEMU_LISTEN_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:6368".to_string()),
            mqtt_host: env::var("MQTT_HOST").unwrap_or_else(|_| "localhost".to_string()),
            mqtt_port: env::var("MQTT_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(1883),
            mqtt_client_id: env::var("MQTT_CLIENT_ID")
                .unwrap_or_else(|_| format!("nemu-core-{}", uuid::Uuid::new_v4())),
            bridges: bridges_from_env(),
            convex_site_url: env::var("NEMU_CONVEX_SITE_URL")
                .ok()
                .filter(|s| !s.is_empty()),
            clerk_issuer: env::var("NEMU_CLERK_ISSUER")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            controller_name: env::var("NEMU_CONTROLLER_NAME")
                .unwrap_or_else(|_| "Home".to_string()),
            updater_socket: env::var("NEMU_UPDATER_SOCKET")
                .ok()
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(crate::updater_control::DEFAULT_UPDATER_SOCKET)),
            log_reader_socket: env::var("NEMU_LOG_READER_SOCKET")
                .ok()
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(crate::log_reader::DEFAULT_LOG_READER_SOCKET)),
            archiver_socket: env::var("NEMU_ARCHIVER_SOCKET")
                .ok()
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(crate::archiver_control::DEFAULT_ARCHIVER_SOCKET)),
            host_firmware: env::var_os("NEMU_HOST_FIRMWARE")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
            convex_url_override: env::var("NEMU_CONVEX_URL").ok(),
            health_trend_journal_path: data_file(
                "NEMU_HEALTH_TREND_JOURNAL_PATH",
                HEALTH_TREND_JOURNAL_FILE,
            ),
            home: HomeConfig {
                history_journal_path: data_file("NEMU_HISTORY_JOURNAL_PATH", HISTORY_JOURNAL_FILE),
                postgres_data_dir: env::var_os("NEMU_POSTGRES_DATA_DIR")
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from),
            },
        }
    }

    pub fn mqtt(&self) -> MqttConfig {
        MqttConfig {
            host: self.mqtt_host.clone(),
            port: self.mqtt_port,
            client_id: self.mqtt_client_id.clone(),
            bridges: self.bridges.clone(),
        }
    }
}

/// The path in `variable`, or `file` in `NEMU_DATA_DIR` (default the
/// working directory).
fn data_file(variable: &str, file: &str) -> PathBuf {
    if let Ok(path) = env::var(variable)
        && !path.is_empty()
    {
        return PathBuf::from(path);
    }
    let dir = env::var("NEMU_DATA_DIR").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(dir).join(file)
}

/// Zigbee is always on. Matter defaults to base topic `matter`; set
/// `MQTT_MATTER_BASE_TOPIC` to empty to disable.
fn bridges_from_env() -> Vec<BridgeConfig> {
    let mut bridges = vec![BridgeConfig {
        protocol: Protocol::Zigbee,
        base_topic: env::var("MQTT_BASE_TOPIC").unwrap_or_else(|_| "zigbee2mqtt".to_string()),
    }];

    let matter_base = env::var("MQTT_MATTER_BASE_TOPIC")
        .unwrap_or_else(|_| "matter".to_string())
        .trim()
        .to_string();
    if !matter_base.is_empty() {
        bridges.push(BridgeConfig {
            protocol: Protocol::Matter,
            base_topic: matter_base,
        });
    }

    bridges
}
