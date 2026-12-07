
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as JsonValue, json};
use uuid::Uuid;

use crate::caller::AuthenticatedClient;
use crate::capabilities::{Availability, CapabilityKind, CapabilityState, PhysicalScope};
use crate::devices::{DeviceLimits, DeviceType, ValueRange};
use crate::error::Result;
use crate::members::require_active_member;
use crate::state::Home;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateField {
    pub name: String,
    pub observable: bool,
    pub settable: bool,
    pub value: FieldValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FieldValue {
    Boolean,
    Enum {
        values: Vec<String>,
    },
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

const READINGS: [(&str, Option<ValueRange>, Option<&str>); 5] = [
    ("temperature", None, Some("°C")),
    ("local_temperature", None, Some("°C")),
    ("humidity", Some(PERCENT), Some("%")),
    ("illuminance", None, Some("lx")),
    ("battery", Some(PERCENT), Some("%")),
];

const SETPOINTS: [&str; 3] = [
    "occupied_heating_setpoint",
    "occupied_cooling_setpoint",
    "current_heating_setpoint",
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

    fn add_set_only(&mut self, name: &str, value: FieldValue) {
        self.add(name, true, value);
        if let Some(field) = self.0.iter_mut().find(|field| field.name == name) {
            field.observable = false;
        }
    }
}

pub fn describe(
    device_type: DeviceType,
    limits: DeviceLimits,
    reported: Option<&JsonValue>,
    capabilities: &[CapabilityKind],
) -> Vec<StateField> {
    let reported = reported.and_then(JsonValue::as_object);
    let reports = |key: &str| reported.is_some_and(|state| state.contains_key(key));
    let reported_str = |key: &str| {
        reported
            .and_then(|state| state.get(key))
            .and_then(JsonValue::as_str)
    };
    let gangs: Vec<&String> = reported
        .map(|state| {
            state
                .keys()
                .filter(|key| key.starts_with("state_"))
                .collect()
        })
        .unwrap_or_default();
    let outlets = reported.map(outlets).unwrap_or_default();
    let mut fields = Fields::default();

    match device_type {
        DeviceType::Strip if !outlets.is_empty() && !reports("state") => {
            fields.add_set_only("state", values(&["ON", "OFF"]));
        }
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
    for (outlet, _) in &outlets {
        fields.add(outlet, true, values(&["ON", "OFF"]));
    }
    if reports("position") {
        let settable = device_type == DeviceType::Cover;
        fields.add("position", settable, numeric(Some(PERCENT), Some("%")));
    }
    if device_type == DeviceType::Climate {
        for setpoint in SETPOINTS {
            let range = limits.setpoint(setpoint);
            if range.is_some() || reports(setpoint) {
                fields.add(setpoint, true, numeric(range, Some("°C")));
            }
        }
        match (&limits.system_modes, reported_str("system_mode")) {
            (Some(modes), _) => fields.add(
                "system_mode",
                true,
                FieldValue::Enum {
                    values: modes.clone(),
                },
            ),
            (None, Some(mode)) => fields.add("system_mode", false, values(&[mode])),
            (None, None) => {}
        }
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

const OUTLET_PREFIX: &str = "outlet_";

fn outlets(state: &Map<String, JsonValue>) -> Vec<(String, JsonValue)> {
    let Some(JsonValue::Array(outlets)) = state.get("outlets") else {
        return Vec::new();
    };
    outlets
        .iter()
        .filter_map(|outlet| {
            let id = match outlet.get("id")? {
                JsonValue::String(id) if !id.is_empty() => id.clone(),
                JsonValue::Number(id) => id.to_string(),
                _ => return None,
            };
            Some((format!("{OUTLET_PREFIX}{id}"), outlet.get("state")?.clone()))
        })
        .collect()
}

pub fn field_values(state: &JsonValue) -> Map<String, JsonValue> {
    let Some(state) = state.as_object() else {
        return Map::new();
    };
    let mut values: Map<String, JsonValue> = state
        .iter()
        .filter(|(key, _)| key.as_str() != "outlets")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    values.extend(outlets(state));
    values
}

pub fn command_payload(payload: &Map<String, JsonValue>) -> JsonValue {
    if let [(field, value)] = payload.iter().collect::<Vec<_>>()[..]
        && let Some(outlet) = field.strip_prefix(OUTLET_PREFIX)
    {
        return json!({ "outlet": outlet, "state": value });
    }
    JsonValue::Object(payload.clone())
}

pub(crate) fn is_outlet_field(field: &str) -> bool {
    field.starts_with(OUTLET_PREFIX)
}

pub async fn state_fields(home: &Home, device_id: Uuid) -> Option<Vec<StateField>> {
    let device = home.registry.get(device_id).await?;
    let limits = home.registry.limits(device_id).await;
    let reported = home.state_cache.get_state(device_id);
    let snapshot = home.capabilities.snapshot();
    let (components, whole): (Vec<&CapabilityState>, Vec<&CapabilityState>) = snapshot
        .capabilities
        .iter()
        .filter(|capability| {
            capability.device.protocol == device.protocol
                && capability.device.external_id == device.external_id
        })
        .partition(|capability| {
            matches!(capability.physical_scope, PhysicalScope::Component { .. })
        });
    let kinds: Vec<CapabilityKind> = whole.iter().map(|capability| capability.kind).collect();
    let mut fields = Fields(describe(
        DeviceType::parse(&device.device_type),
        limits,
        reported.as_ref(),
        &kinds,
    ));
    for capability in components {
        let (_, unit) = capability_field(capability.kind);
        let name = capability_field_name(capability);
        fields.add(&name, false, numeric(None, Some(unit)));
    }
    Some(fields.0)
}

pub(crate) fn capability_field_name(capability: &CapabilityState) -> String {
    let (name, _) = capability_field(capability.kind);
    match &capability.physical_scope {
        PhysicalScope::Component { component_id } => format!("{name}_{component_id}"),
        PhysicalScope::Home | PhysicalScope::Device => name.to_string(),
    }
}

pub(crate) fn capability_reading(capability: &CapabilityState) -> Option<f64> {
    if !matches!(capability.availability, Availability::Available) {
        return None;
    }
    let value = capability.value.as_ref()?;
    let reading = value.value() as f64 / 10_f64.powi(i32::from(value.scale()));
    Some(match capability.kind {
        CapabilityKind::ImportedEnergy | CapabilityKind::ExportedEnergy => reading / 1_000.0,
        CapabilityKind::Power | CapabilityKind::Voltage | CapabilityKind::Current => reading,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStateFields {
    pub device_id: Uuid,
    pub fields: Vec<StateField>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceStateFieldsList {
    pub devices: Vec<DeviceStateFields>,
}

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
        if let Some(fields) = state_fields(home, device_id).await {
            devices.push(DeviceStateFields { device_id, fields });
        }
    }
    Ok(DeviceStateFieldsList { devices })
}

#[cfg(test)]
#[path = "state_fields_tests.rs"]
mod tests;
