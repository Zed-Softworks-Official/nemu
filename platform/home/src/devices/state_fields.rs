//! Device state fields: what each Device reports (observable fields) and
//! what it accepts in a Command (settable fields).
//!
//! Core has no Command manifest, so this is built from what it already
//! knows: the Device type, the limits its bridge reports from z2m
//! `exposes`, the keys of its reported state, and its canonical
//! Capabilities. Defaults match the ones clients use when a Device reports
//! no limits (`@nemu/protocol` `device-limits.ts`). A settable field takes
//! only absolute values: `ON` and `OFF`, never `TOGGLE`.

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::caller::AuthenticatedClient;
use crate::capabilities::CapabilityKind;
use crate::devices::{DeviceLimits, DeviceType, ValueRange};
use crate::error::Result;
use crate::members::require_active_member;
use crate::state::Home;

/// One top-level key of a Device's state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateField {
    pub name: String,
    /// The Device reports it, so a State trigger or condition can watch it.
    pub observable: bool,
    /// A Command can set it, so an action can name it.
    pub settable: bool,
    pub value: FieldValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FieldValue {
    Boolean,
    /// One of these exact values.
    Enum {
        values: Vec<String>,
    },
    /// A number, within `range` when the Device has one.
    Numeric {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        range: Option<ValueRange>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
    },
}

const DEFAULT_BRIGHTNESS: ValueRange = ValueRange { min: 0, max: 254 };
const DEFAULT_COLOR_TEMP: ValueRange = ValueRange { min: 153, max: 500 };
const PERCENT: ValueRange = ValueRange { min: 0, max: 100 };

fn values(values: &[&str]) -> FieldValue {
    FieldValue::Enum {
        values: values.iter().map(|value| value.to_string()).collect(),
    }
}

fn numeric(range: Option<ValueRange>, unit: Option<&str>) -> FieldValue {
    FieldValue::Numeric {
        range,
        unit: unit.map(str::to_string),
    }
}

/// Readings a Device may report, observed only.
const READINGS: [(&str, Option<ValueRange>, Option<&str>); 4] = [
    ("temperature", None, Some("°C")),
    ("humidity", Some(PERCENT), Some("%")),
    ("illuminance", None, Some("lx")),
    ("battery", Some(PERCENT), Some("%")),
];

fn capability_field(kind: CapabilityKind) -> (&'static str, &'static str) {
    match kind {
        CapabilityKind::Power => ("power", "W"),
        CapabilityKind::ImportedEnergy => ("importedEnergy", "kWh"),
        CapabilityKind::ExportedEnergy => ("exportedEnergy", "kWh"),
        CapabilityKind::Voltage => ("voltage", "V"),
        CapabilityKind::Current => ("current", "A"),
    }
}

const CAPABILITY_ORDER: [CapabilityKind; 5] = [
    CapabilityKind::Power,
    CapabilityKind::ImportedEnergy,
    CapabilityKind::ExportedEnergy,
    CapabilityKind::Voltage,
    CapabilityKind::Current,
];

#[derive(Default)]
struct Fields(Vec<StateField>);

impl Fields {
    fn add(&mut self, name: &str, settable: bool, value: FieldValue) {
        if self.0.iter().any(|field| field.name == name) {
            return;
        }
        self.0.push(StateField {
            name: name.to_string(),
            observable: true,
            settable,
            value,
        });
    }
}

/// The state fields of a Device of `device_type` with `limits`, its last
/// `reported` state, and the canonical Capabilities it has.
pub fn describe(
    device_type: DeviceType,
    limits: DeviceLimits,
    reported: Option<&JsonValue>,
    capabilities: &[CapabilityKind],
) -> Vec<StateField> {
    let reported = reported.and_then(JsonValue::as_object);
    let reports = |key: &str| reported.is_some_and(|state| state.contains_key(key));
    let gangs: Vec<&String> = reported
        .map(|state| {
            state
                .keys()
                .filter(|key| key.starts_with("state_"))
                .collect()
        })
        .unwrap_or_default();
    let mut fields = Fields::default();

    match device_type {
        DeviceType::Light | DeviceType::Switch | DeviceType::Strip | DeviceType::Fan
            if gangs.is_empty() || reports("state") =>
        {
            fields.add("state", true, values(&["ON", "OFF"]));
        }
        DeviceType::Lock => fields.add("state", true, values(&["LOCK", "UNLOCK"])),
        DeviceType::Cover => fields.add("state", true, values(&["OPEN", "CLOSE"])),
        DeviceType::Contact => fields.add("contact", false, FieldValue::Boolean),
        DeviceType::Occupancy => fields.add("occupancy", false, FieldValue::Boolean),
        _ => {}
    }
    if reported
        .and_then(|state| state.get("state"))
        .and_then(JsonValue::as_str)
        .is_some_and(|state| state == "ON" || state == "OFF")
    {
        fields.add("state", true, values(&["ON", "OFF"]));
    }
    for gang in gangs {
        fields.add(gang, true, values(&["ON", "OFF"]));
    }

    if limits.brightness.is_some() || reports("brightness") {
        let range = limits.brightness.unwrap_or(DEFAULT_BRIGHTNESS);
        fields.add("brightness", true, numeric(Some(range), None));
    }
    if limits.color_temp.is_some() || reports("color_temp") {
        let range = limits.color_temp.unwrap_or(DEFAULT_COLOR_TEMP);
        fields.add("color_temp", true, numeric(Some(range), Some("mired")));
    }
    for key in ["contact", "occupancy"] {
        if reports(key) {
            fields.add(key, false, FieldValue::Boolean);
        }
    }
    for (key, range, unit) in READINGS {
        if reports(key) {
            fields.add(key, false, numeric(range, unit));
        }
    }
    for kind in CAPABILITY_ORDER {
        if capabilities.contains(&kind) {
            let (name, unit) = capability_field(kind);
            fields.add(name, false, numeric(None, Some(unit)));
        }
    }
    fields.0
}

/// The state fields of the Device `device_id`, or `None` when the Home has
/// no such Device.
pub async fn state_fields(home: &Home, device_id: Uuid) -> Option<Vec<StateField>> {
    let device = home.registry.get(device_id).await?;
    let limits = home.registry.limits(device_id).await;
    let reported = home.state_cache.get_state(device_id);
    let capabilities: Vec<CapabilityKind> = home
        .capabilities
        .snapshot()
        .capabilities
        .iter()
        .filter(|capability| {
            capability.device.protocol == device.protocol
                && capability.device.external_id == device.external_id
        })
        .map(|capability| capability.kind)
        .collect();
    Some(describe(
        DeviceType::parse(&device.device_type),
        limits,
        reported.as_ref(),
        &capabilities,
    ))
}

/// One Device's state fields, as `listDeviceStateFields` lists them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStateFields {
    pub device_id: Uuid,
    pub fields: Vec<StateField>,
}

/// The `deviceStateFields` reply body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceStateFieldsList {
    pub devices: Vec<DeviceStateFields>,
}

/// Any Membership reads every Device's state fields, so an Automation
/// editor offers only what each Device reports and accepts.
pub async fn list_state_fields_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<DeviceStateFieldsList> {
    require_active_member(home, auth).await?;
    let mut ids: Vec<Uuid> = home
        .registry
        .list()
        .await
        .iter()
        .map(|device| device.id)
        .collect();
    ids.sort();
    let mut devices = Vec::with_capacity(ids.len());
    for device_id in ids {
        // A Device that left since the list was read is simply left out.
        if let Some(fields) = state_fields(home, device_id).await {
            devices.push(DeviceStateFields { device_id, fields });
        }
    }
    Ok(DeviceStateFieldsList { devices })
}

#[cfg(test)]
#[path = "state_fields_tests.rs"]
mod tests;
