use std::env;
use std::path::PathBuf;

fn env_truthy(name: &str, default: bool) -> bool {
    match env::var(name) {
        Ok(value) => matches!(
            value.trim(),
            "1" | "true" | "TRUE" | "yes" | "YES" | "on" | "ON"
        ),
        Err(_) => default,
    }
}

/// Device bus protocol behind an MQTT bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Protocol {
    Zigbee,
    Matter,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Protocol::Zigbee => "zigbee",
            Protocol::Matter => "matter",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "zigbee" => Some(Protocol::Zigbee),
            "matter" => Some(Protocol::Matter),
            _ => None,
        }
    }
}

impl std::fmt::Display for Protocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One MQTT bridge (zigbee2mqtt, nemu-matter, …) core listens to.
#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub protocol: Protocol,
    pub base_topic: String,
}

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
    pub tls_enabled: bool,
    pub tls_cert_path: Option<String>,
    pub tls_key_path: Option<String>,
    pub tls_extra_sans: Vec<String>,
    /// The host Updater's control socket (ADR-0033).
    pub updater_socket: PathBuf,
}

impl Config {
    pub fn from_env() -> Self {
        let tls_cert_path = env::var("NEMU_TLS_CERT_PATH")
            .ok()
            .filter(|s| !s.is_empty());
        let tls_key_path = env::var("NEMU_TLS_KEY_PATH").ok().filter(|s| !s.is_empty());
        let tls_extra_sans = env::var("NEMU_TLS_SAN")
            .ok()
            .map(|value| {
                value
                    .split(',')
                    .map(|part| part.trim().to_string())
                    .filter(|part| !part.is_empty())
                    .collect()
            })
            .unwrap_or_default();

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
            tls_enabled: env_truthy("NEMU_TLS", true),
            tls_cert_path,
            tls_key_path,
            tls_extra_sans,
            updater_socket: env::var("NEMU_UPDATER_SOCKET")
                .ok()
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(crate::updater_control::DEFAULT_UPDATER_SOCKET)),
        }
    }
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
