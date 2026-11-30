//! What the MQTT transport needs to connect. `nemu` (core) builds it from
//! the environment.

use nemu_home::devices::Protocol;

/// One MQTT bridge (zigbee2mqtt, nemu-matter, …) core listens to.
#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub protocol: Protocol,
    pub base_topic: String,
}

#[derive(Debug, Clone)]
pub struct MqttConfig {
    pub host: String,
    pub port: u16,
    pub client_id: String,
    pub bridges: Vec<BridgeConfig>,
}
