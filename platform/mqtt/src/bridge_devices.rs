//! The Device inventory a bridge publishes on `bridge/devices`, in
//! Zigbee2MQTT's shape (the Matter adapter publishes the same shape), and its
//! translation into `nemu-home`'s `DeviceDescriptor`.

use nemu_home::devices::{DeviceDescriptor, DeviceLimits, DeviceType, ValueRange};
use serde::Deserialize;
use serde_json::Value as JsonValue;

use crate::z2m::Z2mError;

/// 1000 K, warmer than any lamp. Matter's "no limit" default is above this.
const MAX_PLAUSIBLE_MIREDS: i64 = 1000;
const ACCESS_SET: u64 = 0b010;

#[derive(Debug, Deserialize)]
struct Z2mDeviceDescriptor {
    ieee_address: String,
    friendly_name: String,
    #[serde(rename = "type", default)]
    device_type: Option<String>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    definition: Option<Z2mDefinition>,
}

#[derive(Debug, Deserialize)]
struct Z2mDefinition {
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    exposes: Option<Vec<JsonValue>>,
}

/// The bridge's Devices, without the Zigbee coordinator, which is not a
/// controllable end Device.
pub(crate) fn parse_devices_payload(payload: &str) -> Result<Vec<DeviceDescriptor>, Z2mError> {
    let descriptors: Vec<Z2mDeviceDescriptor> =
        serde_json::from_str(payload).map_err(|e| Z2mError::InvalidPayload(e.to_string()))?;
    Ok(descriptors
        .into_iter()
        .filter(|desc| {
            !desc
                .device_type
                .as_deref()
                .is_some_and(|bridge_type| bridge_type.eq_ignore_ascii_case("Coordinator"))
        })
        .map(normalize)
        .collect())
}

fn normalize(desc: Z2mDeviceDescriptor) -> DeviceDescriptor {
    let exposes = desc
        .definition
        .as_ref()
        .and_then(|definition| definition.exposes.as_deref());
    let device_type =
        device_type(desc.device_type.as_deref(), exposes).unwrap_or(DeviceType::Other);
    let limits = exposes.map(limits_from_exposes).unwrap_or_default();
    let model = desc
        .definition
        .and_then(|definition| definition.model)
        .or(desc.model_id);
    DeviceDescriptor {
        external_id: desc.ieee_address,
        friendly_name: desc.friendly_name,
        device_type,
        model,
        limits,
    }
}

/// A Device joined through a `device_joined` or `device_interview` event.
/// `device_type` is `None` when the event names no type on the list.
#[derive(Debug)]
pub(crate) struct JoinedDevice<'a> {
    pub(crate) friendly_name: &'a str,
    pub(crate) device_type: Option<DeviceType>,
    pub(crate) model: Option<&'a str>,
}

pub(crate) fn joined_device<'a>(data: &'a JsonValue, external_id: &'a str) -> JoinedDevice<'a> {
    let field = |nested: &str, top: &str| {
        data.pointer(nested)
            .or_else(|| data.get(top))
            .and_then(JsonValue::as_str)
    };
    let friendly_name = data
        .get("friendly_name")
        .or_else(|| data.pointer("/device/friendly_name"))
        .and_then(JsonValue::as_str)
        .unwrap_or(external_id);
    let exposes = data
        .pointer("/device/definition/exposes")
        .or_else(|| data.pointer("/definition/exposes"))
        .and_then(JsonValue::as_array);
    JoinedDevice {
        friendly_name,
        device_type: device_type(field("/device/type", "type"), exposes.map(Vec::as_slice)),
        model: field("/device/definition/model", "model"),
    }
}

fn device_type(bridge_type: Option<&str>, exposes: Option<&[JsonValue]>) -> Option<DeviceType> {
    exposes.and_then(device_type_from_exposes).or_else(|| {
        bridge_type
            .map(DeviceType::parse)
            .filter(|device_type| *device_type != DeviceType::Other)
    })
}

fn device_type_from_exposes(exposes: &[JsonValue]) -> Option<DeviceType> {
    exposes.iter().find_map(|expose| {
        let by_type = match expose.get("type").and_then(JsonValue::as_str) {
            Some("light") => Some(DeviceType::Light),
            Some("switch") => Some(DeviceType::Switch),
            Some("strip") => Some(DeviceType::Strip),
            Some("lock") => Some(DeviceType::Lock),
            Some("cover") => Some(DeviceType::Cover),
            Some("fan") => Some(DeviceType::Fan),
            Some("climate") => Some(DeviceType::Climate),
            _ => None,
        };
        by_type.or(match expose.get("property").and_then(JsonValue::as_str) {
            Some("contact") => Some(DeviceType::Contact),
            Some("occupancy") => Some(DeviceType::Occupancy),
            Some("temperature") => Some(DeviceType::Sensor),
            _ => None,
        })
    })
}

fn limits_from_exposes(exposes: &[JsonValue]) -> DeviceLimits {
    DeviceLimits {
        brightness: exposed_range(exposes, "brightness").filter(|range| range.min >= 0),
        color_temp: exposed_range(exposes, "color_temp")
            .filter(|range| range.min > 0 && range.max <= MAX_PLAUSIBLE_MIREDS),
        occupied_heating_setpoint: exposed_range(exposes, "occupied_heating_setpoint"),
        occupied_cooling_setpoint: exposed_range(exposes, "occupied_cooling_setpoint"),
        current_heating_setpoint: exposed_range(exposes, "current_heating_setpoint"),
        system_modes: exposed(exposes, "system_mode", enum_values),
    }
}

/// What `read` finds in a settable property, at the top level or among the
/// features of a light, switch or climate expose.
fn exposed<T>(
    exposes: &[JsonValue],
    property: &str,
    read: fn(&JsonValue) -> Option<T>,
) -> Option<T> {
    exposes.iter().find_map(|expose| {
        settable(expose, property).and_then(read).or_else(|| {
            let features = expose.get("features")?.as_array()?;
            features
                .iter()
                .find_map(|feature| settable(feature, property).and_then(read))
        })
    })
}

/// `expose` when it is `property` and a Command can set it.
fn settable<'a>(expose: &'a JsonValue, property: &str) -> Option<&'a JsonValue> {
    if expose.get("property")?.as_str()? != property {
        return None;
    }
    expose
        .get("access")
        .and_then(JsonValue::as_u64)
        .is_none_or(|access| access & ACCESS_SET != 0)
        .then_some(expose)
}

/// The range of a settable numeric property.
fn exposed_range(exposes: &[JsonValue], property: &str) -> Option<ValueRange> {
    exposed(exposes, property, value_range)
}

/// The whole values within the numeric expose's `value_min`..`value_max`.
fn value_range(expose: &JsonValue) -> Option<ValueRange> {
    let min = expose.get("value_min")?.as_f64()?.ceil() as i64;
    let max = expose.get("value_max")?.as_f64()?.floor() as i64;
    (min < max).then_some(ValueRange { min, max })
}

/// An enum expose's `values`, when it names at least one.
fn enum_values(expose: &JsonValue) -> Option<Vec<String>> {
    let values: Vec<String> = expose
        .get("values")?
        .as_array()?
        .iter()
        .filter_map(|value| value.as_str().map(str::to_owned))
        .collect();
    (!values.is_empty()).then_some(values)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nemu_home::devices::{DeviceLimits, DeviceType};
    use serde_json::{Value as JsonValue, json};

    fn one(device: JsonValue) -> DeviceDescriptor {
        let mut devices = parse_devices_payload(&json!([device]).to_string()).unwrap();
        assert_eq!(devices.len(), 1);
        devices.remove(0)
    }

    fn limits(exposes: JsonValue) -> DeviceLimits {
        one(json!({
            "ieee_address": "0x1",
            "friendly_name": "Lamp",
            "type": "Router",
            "definition": { "model": "M", "exposes": exposes }
        }))
        .limits
    }

    fn numeric(property: &str, min: JsonValue, max: JsonValue) -> JsonValue {
        json!({
            "type": "numeric", "name": property, "property": property,
            "access": 7, "value_min": min, "value_max": max
        })
    }

    #[test]
    fn normalizes_bridge_devices_and_drops_the_coordinator() {
        let payload = r#"[
            {
                "ieee_address": "0x00124b0012345678",
                "type": "Router",
                "friendly_name": "Kitchen Light",
                "model_id": "TRADFRI",
                "definition": { "model": "TRADFRI bulb E26", "exposes": [{"type":"light"}] }
            },
            {
                "ieee_address": "0x0000000000000000",
                "type": "Coordinator",
                "friendly_name": "Coordinator"
            }
        ]"#;
        let devices = parse_devices_payload(payload).unwrap();
        assert_eq!(devices.len(), 1);
        let light = &devices[0];
        assert_eq!(light.external_id, "0x00124b0012345678");
        assert_eq!(light.friendly_name, "Kitchen Light");
        assert_eq!(light.device_type, DeviceType::Light);
        assert_eq!(light.model.as_deref(), Some("TRADFRI bulb E26"));
    }

    #[test]
    fn falls_back_to_model_id() {
        let device = one(json!({
            "ieee_address": "0x2",
            "friendly_name": "Plug",
            "type": "EndDevice",
            "model_id": "lumi.plug"
        }));
        assert_eq!(device.model.as_deref(), Some("lumi.plug"));
    }

    #[test]
    fn zigbee2mqtt_type_words_become_other() {
        let device_type = |bridge_type: JsonValue| {
            let mut device = json!({ "ieee_address": "0x2", "friendly_name": "Plug" });
            if !bridge_type.is_null() {
                device["type"] = bridge_type;
            }
            one(device).device_type
        };
        assert_eq!(device_type(json!("Router")), DeviceType::Other);
        assert_eq!(device_type(json!("EndDevice")), DeviceType::Other);
        assert_eq!(device_type(json!("Unknown")), DeviceType::Other);
        assert_eq!(device_type(JsonValue::Null), DeviceType::Other);
    }

    #[test]
    fn matter_bridge_types_map_directly() {
        let device_type = |bridge_type: &str| {
            one(json!({
                "ieee_address": "n1",
                "friendly_name": "Strip",
                "type": bridge_type,
                "definition": { "exposes": [] }
            }))
            .device_type
        };
        assert_eq!(device_type("light"), DeviceType::Light);
        assert_eq!(device_type("switch"), DeviceType::Switch);
        assert_eq!(device_type("strip"), DeviceType::Strip);
    }

    #[test]
    fn a_joined_device_gets_the_device_type_its_snapshot_entry_gets() {
        let definition = json!({
            "model": "TRADFRI bulb E26",
            "exposes": [{ "type": "light", "features": [] }]
        });
        let interview = json!({
            "friendly_name": "Kitchen Light",
            "ieee_address": "0x1",
            "status": "successful",
            "supported": true,
            "definition": definition
        });
        let snapshot = one(json!({
            "ieee_address": "0x1",
            "friendly_name": "Kitchen Light",
            "type": "Router",
            "definition": definition
        }));
        assert_eq!(
            joined_device(&interview, "0x1").device_type,
            Some(DeviceType::Light)
        );
        assert_eq!(snapshot.device_type, DeviceType::Light);

        let bare = json!({ "ieee_address": "0x2", "status": "successful", "type": "Router" });
        let bare_snapshot = one(json!({
            "ieee_address": "0x2",
            "friendly_name": "0x2",
            "type": "Router"
        }));
        assert_eq!(joined_device(&bare, "0x2").device_type, None);
        assert_eq!(bare_snapshot.device_type, DeviceType::Other);
    }

    #[test]
    fn a_joined_device_reads_its_name_and_model_from_the_event() {
        let nested = json!({
            "ieee_address": "0x3",
            "status": "successful",
            "device": {
                "friendly_name": "Hall Plug",
                "type": "strip",
                "definition": { "model": "P1" }
            }
        });
        let joined = joined_device(&nested, "0x3");
        assert_eq!(joined.friendly_name, "Hall Plug");
        assert_eq!(joined.model, Some("P1"));
        assert_eq!(joined.device_type, Some(DeviceType::Strip));
        assert_eq!(joined_device(&json!({}), "0x4").friendly_name, "0x4");
    }

    #[test]
    fn infers_device_type_from_exposes() {
        let device_type = |exposes: JsonValue| {
            one(json!({
                "ieee_address": "0x3",
                "friendly_name": "D",
                "type": "Router",
                "definition": { "exposes": exposes }
            }))
            .device_type
        };
        assert_eq!(device_type(json!([{ "type": "cover" }])), DeviceType::Cover);
        assert_eq!(
            device_type(json!([{ "type": "binary", "property": "contact" }])),
            DeviceType::Contact
        );
        assert_eq!(
            device_type(json!([{ "type": "numeric", "property": "temperature" }])),
            DeviceType::Sensor
        );
        assert_eq!(device_type(json!([])), DeviceType::Other);
    }

    #[test]
    fn reads_light_feature_limits() {
        let found = limits(json!([
            { "type": "light", "features": [
                { "type": "binary", "property": "state", "access": 7 },
                numeric("brightness", json!(0), json!(254)),
                numeric("color_temp", json!(250), json!(454)),
            ]},
            { "type": "numeric", "property": "linkquality", "access": 1 }
        ]));
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            json!({
                "brightness": { "min": 0, "max": 254 },
                "colorTemp": { "min": 250, "max": 454 }
            })
        );
    }

    #[test]
    fn reads_a_thermostats_setpoint_limits_and_modes() {
        let found = limits(json!([{ "type": "climate", "features": [
            {
                "type": "numeric", "property": "occupied_heating_setpoint", "access": 7,
                "value_min": 5, "value_max": 30, "value_step": 0.5, "unit": "°C"
            },
            {
                "type": "numeric", "property": "occupied_cooling_setpoint", "access": 7,
                "value_min": 10.5, "value_max": 35, "unit": "°C"
            },
            { "type": "numeric", "property": "local_temperature", "access": 5, "unit": "°C" },
            {
                "type": "enum", "property": "system_mode", "access": 7,
                "values": ["off", "heat", "cool"]
            },
            { "type": "enum", "property": "running_state", "access": 5, "values": ["idle", "heat"] },
        ]}]));
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            json!({
                "occupiedHeatingSetpoint": { "min": 5, "max": 30 },
                // Only whole degrees the Device accepts.
                "occupiedCoolingSetpoint": { "min": 11, "max": 35 },
                "systemModes": ["off", "heat", "cool"],
            })
        );
        assert_eq!(
            serde_json::to_value(limits(json!([numeric(
                "current_heating_setpoint",
                json!(4),
                json!(29.5)
            )])))
            .unwrap(),
            json!({ "currentHeatingSetpoint": { "min": 4, "max": 29 } })
        );
    }

    #[test]
    fn modes_a_thermostat_only_reports_are_not_limits() {
        assert!(
            limits(json!([{
                "type": "enum", "property": "system_mode", "access": 1,
                "values": ["off", "heat"]
            }]))
            .is_empty()
        );
        assert!(
            limits(json!([{
                "type": "enum", "property": "system_mode", "access": 7, "values": []
            }]))
            .is_empty()
        );
    }

    #[test]
    fn a_device_that_reports_no_limits_has_none() {
        assert!(limits(json!([])).is_empty());
        assert!(
            limits(json!([{ "type": "light", "features": [
                { "type": "numeric", "property": "brightness", "access": 7 }
            ]}]))
            .is_empty()
        );
    }

    #[test]
    fn unusable_limits_are_dropped() {
        assert!(limits(json!([numeric("color_temp", json!(0), json!(65279))])).is_empty());
        assert!(limits(json!([numeric("color_temp", json!(153), json!(65279))])).is_empty());
        assert!(limits(json!([numeric("brightness", json!(254), json!(0))])).is_empty());
        assert!(limits(json!([numeric("brightness", json!("0"), json!(254))])).is_empty());
    }

    #[test]
    fn a_read_only_reading_is_not_a_limit() {
        assert!(
            limits(json!([{
                "type": "numeric", "property": "brightness", "access": 1,
                "value_min": 0, "value_max": 100
            }]))
            .is_empty()
        );
    }
}
