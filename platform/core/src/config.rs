use std::env;
use std::path::PathBuf;

use nemu_home::config::{HEALTH_TREND_JOURNAL_FILE, HISTORY_JOURNAL_FILE, HomeConfig};
use nemu_home::devices::Protocol;
use nemu_mqtt::{BridgeConfig, MqttConfig, MqttCredentials};

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub valkey_url: Option<String>,
    pub listen_addr: String,
    pub mqtt_host: String,
    pub mqtt_port: u16,
    pub mqtt_client_id: String,
    pub mqtt_credentials: Option<MqttCredentials>,
    pub bridges: Vec<BridgeConfig>,
    pub convex_site_url: Option<String>,
    pub clerk_issuer: Option<String>,
    pub controller_name: String,
    pub updater_socket: PathBuf,
    pub log_reader_socket: PathBuf,
    pub archiver_socket: PathBuf,
    pub restarter_socket: PathBuf,
    pub system_bus_socket: Option<PathBuf>,
    pub host_firmware: Option<PathBuf>,
    pub convex_url_override: Option<String>,
    pub health_trend_journal_path: PathBuf,
    pub home: HomeConfig,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            database_url: env::var("DATABASE_URL")
                .unwrap_or_else(|_| "postgres://nemu:nemu@localhost:5432/nemu".to_string()),
            valkey_url: env::var("NEMU_VALKEY_URL")
                .ok()
                .map(|url| url.trim().to_string())
                .filter(|url| !url.is_empty()),
            listen_addr: env::var("NEMU_LISTEN_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:6368".to_string()),
            mqtt_host: env::var("MQTT_HOST").unwrap_or_else(|_| "localhost".to_string()),
            mqtt_port: env::var("MQTT_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(1883),
            mqtt_client_id: env::var("MQTT_CLIENT_ID")
                .unwrap_or_else(|_| format!("nemu-core-{}", uuid::Uuid::new_v4())),
            mqtt_credentials: MqttCredentials::from_values(
                env::var("MQTT_USERNAME").ok(),
                env::var("MQTT_PASSWORD").ok(),
            ),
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
            restarter_socket: env::var("NEMU_RESTARTER_SOCKET")
                .ok()
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    PathBuf::from(crate::restarter_control::DEFAULT_RESTARTER_SOCKET)
                }),
            system_bus_socket: env::var_os("NEMU_SYSTEM_BUS_SOCKET")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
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
            credentials: self.mqtt_credentials.clone(),
            bridges: self.bridges.clone(),
        }
    }
}

fn data_file(variable: &str, file: &str) -> PathBuf {
    if let Ok(path) = env::var(variable)
        && !path.is_empty()
    {
        return PathBuf::from(path);
    }
    let dir = env::var("NEMU_DATA_DIR").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(dir).join(file)
}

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
