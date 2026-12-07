
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValueRange {
    pub min: i64,
    pub max: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brightness: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_temp: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_heating_setpoint: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_cooling_setpoint: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_heating_setpoint: Option<ValueRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_modes: Option<Vec<String>>,
}

impl DeviceLimits {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    pub fn setpoint(&self, field: &str) -> Option<ValueRange> {
        match field {
            "occupied_heating_setpoint" => self.occupied_heating_setpoint,
            "occupied_cooling_setpoint" => self.occupied_cooling_setpoint,
            "current_heating_setpoint" => self.current_heating_setpoint,
            _ => None,
        }
    }
}
