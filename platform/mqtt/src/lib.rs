//! The MQTT transport (ADR-0002): the connection to the adapter bridges,
//! Zigbee2MQTT and meter translation, and ingest into `nemu-home`. Raw
//! bridge payloads are normalized here; the domain never sees them.

mod bridge_devices;
mod config;
mod connection;
mod meters;
mod publisher;
mod z2m;

pub use config::{BridgeConfig, MqttConfig};
pub use connection::{MqttHandle, create_client, spawn_mqtt_loop};
