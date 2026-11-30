//! The lowest and highest values a Device accepts. Its bridge reports them in
//! `bridge/devices`, and `nemu-mqtt` reads them into a `DeviceDescriptor`.
//!
//! Limits live in memory: `bridge/devices` is retained, so they come back when
//! the Controller reconnects to MQTT. A control whose limits a Device does not
//! report, or reports as something unusable, is left out. Clients then fall
//! back to the ranges in `@nemu/protocol` `device-limits.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValueRange {
    pub min: i64,
    pub max: i64,
}

/// Matches `@nemu/protocol` `deviceLimitsSchema`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLimits {
    /// In the Device's native steps, 0-254 for most.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brightness: Option<ValueRange>,
    /// In mireds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_temp: Option<ValueRange>,
}

impl DeviceLimits {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}
