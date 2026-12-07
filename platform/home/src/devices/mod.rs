mod descriptor;
mod device_type;
pub(crate) mod limits;
mod protocol;
pub(crate) mod registry;
pub(crate) mod setup_store;
pub(crate) mod state_cache;
pub(crate) mod state_fields;
mod state_report;

pub use descriptor::DeviceDescriptor;
pub use device_type::DeviceType;
pub use limits::{DeviceLimits, ValueRange};
pub use protocol::Protocol;
pub use registry::DeviceRegistry;
pub use state_cache::{DeviceStateChange, StateCache};
pub use state_fields::{
    DeviceStateFields, DeviceStateFieldsList, FieldValue, StateField, command_payload, describe,
    field_values, list_state_fields_for_client, state_fields,
};
pub use state_report::record_state;

pub use nemu_db::models::Device;

pub fn device_topic_id(device: &Device) -> &str {
    match device_protocol(device) {
        Protocol::Zigbee => &device.friendly_name,
        Protocol::Matter => &device.external_id,
    }
}

pub fn device_protocol(device: &Device) -> Protocol {
    Protocol::parse(&device.protocol).unwrap_or(Protocol::Zigbee)
}
