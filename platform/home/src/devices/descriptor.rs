
use crate::devices::{DeviceLimits, DeviceType};

#[derive(Debug, Clone)]
pub struct DeviceDescriptor {
    pub external_id: String,
    pub friendly_name: String,
    pub device_type: DeviceType,
    pub model: Option<String>,
    pub limits: DeviceLimits,
}
