//! The Device description Zigbee2MQTT publishes on `bridge/devices`. The
//! registry reads it to sync Devices, so it lives with them; `nemu-mqtt`
//! parses it.

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Z2mDeviceDescriptor {
    pub ieee_address: String,
    pub friendly_name: String,
    #[serde(rename = "type")]
    pub device_type: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub definition: Option<Z2mDefinition>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Z2mDefinition {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub exposes: Option<Vec<JsonValue>>,
}
