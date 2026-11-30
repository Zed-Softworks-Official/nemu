//! The Device inventory a bridge publishes on `bridge/devices`, in
//! Zigbee2MQTT's shape (the Matter adapter publishes the same shape), and its
//! translation into `nemu-home`'s `DeviceDescriptor`.

use nemu_home::devices::{DeviceDescriptor, DeviceLimits, ValueRange};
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
    #[serde(rename = "type")]
    device_type: String,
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
        .filter(|desc| !desc.device_type.eq_ignore_ascii_case("Coordinator"))
        .map(normalize)
        .collect())
}

fn normalize(desc: Z2mDeviceDescriptor) -> DeviceDescriptor {
    let exposes = desc
        .definition
        .as_ref()
        .and_then(|definition| definition.exposes.as_deref());
    let device_type = exposes
        .and_then(device_type_from_exposes)
        .map(str::to_string)
        .unwrap_or_else(|| desc.device_type.to_lowercase());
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

fn device_type_from_exposes(exposes: &[JsonValue]) -> Option<&'static str> {
    exposes.iter().find_map(|expose| {
        let by_type = match expose.get("type").and_then(JsonValue::as_str) {
            Some("light") => Some("light"),
            Some("switch") => Some("switch"),
            Some("strip") => Some("strip"),
            Some("lock") => Some("lock"),
            Some("cover") => Some("cover"),
            Some("fan") => Some("fan"),
            Some("climate") => Some("climate"),
            _ => None,
        };
        by_type.or(match expose.get("property").and_then(JsonValue::as_str) {
            Some("contact") => Some("contact"),
            Some("occupancy") => Some("occupancy"),
            Some("temperature") => Some("sensor"),
            _ => None,
        })
    })
}

fn limits_from_exposes(exposes: &[JsonValue]) -> DeviceLimits {
    DeviceLimits {
        brightness: exposed_range(exposes, "brightness").filter(|range| range.min >= 0),
        color_temp: exposed_range(exposes, "color_temp")
            .filter(|range| range.min > 0 && range.max <= MAX_PLAUSIBLE_MIREDS),
    }
}

/// The range of a settable numeric property, at the top level or among the
/// features of a light or switch.
fn exposed_range(exposes: &[JsonValue], property: &str) -> Option<ValueRange> {
    exposes.iter().find_map(|expose| {
        value_range(expose, property).or_else(|| {
            let features = expose.get("features")?.as_array()?;
            features
                .iter()
                .find_map(|feature| value_range(feature, property))
        })
    })
}

fn value_range(expose: &JsonValue, property: &str) -> Option<ValueRange> {
    if expose.get("property")?.as_str()? != property {
        return None;
    }
    let settable = expose
        .get("access")
        .and_then(JsonValue::as_u64)
        .is_none_or(|access| access & ACCESS_SET != 0);
    if !settable {
        return None;
    }
    let min = expose.get("value_min")?.as_f64()?.ceil() as i64;
    let max = expose.get("value_max")?.as_f64()?.floor() as i64;
    (min < max).then_some(ValueRange { min, max })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nemu_home::devices::DeviceLimits;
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
        assert_eq!(light.device_type, "light");
        assert_eq!(light.model.as_deref(), Some("TRADFRI bulb E26"));
    }

    #[test]
    fn falls_back_to_model_id_and_bridge_type() {
        let device = one(json!({
            "ieee_address": "0x2",
            "friendly_name": "Plug",
            "type": "EndDevice",
            "model_id": "lumi.plug"
        }));
        assert_eq!(device.model.as_deref(), Some("lumi.plug"));
        assert_eq!(device.device_type, "enddevice");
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
        assert_eq!(device_type(json!([{ "type": "cover" }])), "cover");
        assert_eq!(
            device_type(json!([{ "type": "binary", "property": "contact" }])),
            "contact"
        );
        assert_eq!(
            device_type(json!([{ "type": "numeric", "property": "temperature" }])),
            "sensor"
        );
        assert_eq!(device_type(json!([])), "router");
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
