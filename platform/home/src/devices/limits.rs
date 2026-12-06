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
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLimits {
    /// In the Device's native steps, 0-254 for most.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brightness: Option<ValueRange>,
    /// In mireds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_temp: Option<ValueRange>,
    /// A thermostat's setpoints, in whole °C it accepts (NEM-442).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_heating_setpoint: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_cooling_setpoint: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_heating_setpoint: Option<ValueRange>,
    /// The `system_mode` values a thermostat accepts, as it names them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_modes: Option<Vec<String>>,
}

impl DeviceLimits {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// The range of the thermostat setpoint `field`, when the Device reports
    /// one.
    pub fn setpoint(&self, field: &str) -> Option<ValueRange> {
        match field {
            "occupied_heating_setpoint" => self.occupied_heating_setpoint,
            "occupied_cooling_setpoint" => self.occupied_cooling_setpoint,
            "current_heating_setpoint" => self.current_heating_setpoint,
            _ => None,
        }
    }
}
