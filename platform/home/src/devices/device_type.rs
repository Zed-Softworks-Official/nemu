use serde::{Deserialize, Serialize};

/// A Device's presentation category (ADR-0040). Adapters map their protocol's
/// vocabulary onto it; any value Core doesn't recognise is `Other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(into = "&'static str", from = "String")]
pub enum DeviceType {
    Light,
    Switch,
    Strip,
    Lock,
    Cover,
    Fan,
    Climate,
    Contact,
    Occupancy,
    Sensor,
    Other,
}

impl DeviceType {
    pub fn as_str(self) -> &'static str {
        match self {
            DeviceType::Light => "light",
            DeviceType::Switch => "switch",
            DeviceType::Strip => "strip",
            DeviceType::Lock => "lock",
            DeviceType::Cover => "cover",
            DeviceType::Fan => "fan",
            DeviceType::Climate => "climate",
            DeviceType::Contact => "contact",
            DeviceType::Occupancy => "occupancy",
            DeviceType::Sensor => "sensor",
            DeviceType::Other => "other",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "light" => DeviceType::Light,
            "switch" => DeviceType::Switch,
            "strip" => DeviceType::Strip,
            "lock" => DeviceType::Lock,
            "cover" => DeviceType::Cover,
            "fan" => DeviceType::Fan,
            "climate" => DeviceType::Climate,
            "contact" => DeviceType::Contact,
            "occupancy" => DeviceType::Occupancy,
            "sensor" => DeviceType::Sensor,
            _ => DeviceType::Other,
        }
    }
}

impl From<String> for DeviceType {
    fn from(value: String) -> Self {
        DeviceType::parse(&value)
    }
}

impl From<DeviceType> for &'static str {
    fn from(device_type: DeviceType) -> Self {
        device_type.as_str()
    }
}
