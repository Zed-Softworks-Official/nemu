//! A Device as its bridge describes it in `bridge/devices`, already normalized
//! by `nemu-mqtt`. The registry syncs Devices from these.

use crate::devices::{DeviceLimits, DeviceType};

#[derive(Debug, Clone)]
pub struct DeviceDescriptor {
    /// The bridge-scoped identity: the ieee address for Zigbee, the node id for
    /// Matter.
    pub external_id: String,
    pub friendly_name: String,
    pub device_type: DeviceType,
    pub model: Option<String>,
    pub limits: DeviceLimits,
}
