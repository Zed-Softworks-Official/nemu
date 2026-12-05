use serde_json::json;

use super::{FieldValue, StateField, command_payload, describe, field_values};
use crate::capabilities::CapabilityKind;
use crate::devices::{DeviceLimits, DeviceType, ValueRange};

fn on_off() -> FieldValue {
    FieldValue::Enum {
        values: vec!["ON".into(), "OFF".into()],
    }
}

fn settable(name: &str, value: FieldValue) -> StateField {
    StateField {
        name: name.into(),
        observable: true,
        settable: true,
        value,
    }
}

fn observed(name: &str, value: FieldValue) -> StateField {
    StateField {
        name: name.into(),
        observable: true,
        settable: false,
        value,
    }
}

fn numeric(min: i64, max: i64, unit: Option<&str>) -> FieldValue {
    FieldValue::Numeric {
        range: Some(ValueRange { min, max }),
        unit: unit.map(str::to_string),
    }
}

#[test]
fn a_light_is_switched_and_dimmed_within_its_own_brightness_range() {
    let limits = DeviceLimits {
        brightness: Some(ValueRange { min: 1, max: 254 }),
        ..DeviceLimits::default()
    };
    assert_eq!(
        describe(DeviceType::Light, limits, None, &[]),
        [
            settable("state", on_off()),
            settable("brightness", numeric(1, 254, None)),
        ]
    );
}

#[test]
fn a_light_that_reports_no_limits_gets_the_default_ranges_for_what_it_reports() {
    let reported = json!({ "state": "ON", "brightness": 80, "color_temp": 300 });
    assert_eq!(
        describe(
            DeviceType::Light,
            DeviceLimits::default(),
            Some(&reported),
            &[]
        ),
        [
            settable("state", on_off()),
            settable("brightness", numeric(0, 254, None)),
            settable("color_temp", numeric(153, 500, Some("mired"))),
        ]
    );
    // An on/off-only light offers no brightness.
    assert_eq!(
        describe(
            DeviceType::Light,
            DeviceLimits::default(),
            Some(&json!({ "state": "OFF" })),
            &[]
        ),
        [settable("state", on_off())]
    );
}

#[test]
fn a_plug_is_switched_and_reports_its_power() {
    assert_eq!(
        describe(
            DeviceType::Switch,
            DeviceLimits::default(),
            Some(&json!({ "state": "ON", "linkquality": 120 })),
            &[CapabilityKind::Power],
        ),
        [
            settable("state", on_off()),
            observed(
                "power",
                FieldValue::Numeric {
                    range: None,
                    unit: Some("W".into())
                }
            ),
        ]
    );
}

#[test]
fn a_contact_sensor_is_only_observed() {
    let fields = describe(
        DeviceType::Contact,
        DeviceLimits::default(),
        Some(&json!({ "contact": true, "battery": 91 })),
        &[],
    );
    assert_eq!(
        fields,
        [
            observed("contact", FieldValue::Boolean),
            observed("battery", numeric(0, 100, Some("%"))),
        ]
    );
    assert!(fields.iter().all(|field| !field.settable));
}

#[test]
fn each_gang_of_a_multi_gang_switch_is_its_own_field() {
    assert_eq!(
        describe(
            DeviceType::Switch,
            DeviceLimits::default(),
            Some(&json!({ "state_left": "ON", "state_right": "OFF" })),
            &[],
        ),
        [
            settable("state_left", on_off()),
            settable("state_right", on_off()),
        ]
    );
}

fn strip_state() -> serde_json::Value {
    json!({
        "outlets": [
            { "id": "1", "name": "Lamp", "state": "ON" },
            { "id": 2, "name": "Kettle", "state": "OFF" },
        ],
        "power": 12.5,
    })
}

#[test]
fn each_outlet_of_a_strip_is_its_own_field_and_state_switches_them_all() {
    assert_eq!(
        describe(
            DeviceType::Strip,
            DeviceLimits::default(),
            Some(&strip_state()),
            &[],
        ),
        [
            // The strip reports no state of its own, so `state` is only set.
            StateField {
                name: "state".into(),
                observable: false,
                settable: true,
                value: on_off(),
            },
            settable("outlet_1", on_off()),
            settable("outlet_2", on_off()),
        ]
    );
}

#[test]
fn the_values_of_a_strip_name_each_outlet_as_its_field() {
    assert_eq!(
        field_values(&strip_state()),
        json!({ "outlet_1": "ON", "outlet_2": "OFF", "power": 12.5 })
            .as_object()
            .unwrap()
            .clone()
    );
    // Any other Device's values are its reported state.
    let light = json!({ "state": "ON", "brightness": 80 });
    assert_eq!(&field_values(&light), light.as_object().unwrap());
}

#[test]
fn an_action_on_one_outlet_is_sent_as_that_outlets_command() {
    let payload = json!({ "outlet_2": "OFF" });
    assert_eq!(
        command_payload(payload.as_object().unwrap()),
        json!({ "outlet": "2", "state": "OFF" })
    );
    // Anything else is sent as it is.
    let payload = json!({ "state": "ON", "brightness": 102 });
    assert_eq!(command_payload(payload.as_object().unwrap()), payload);
}

#[test]
fn a_cover_is_opened_closed_and_moved_to_a_position() {
    assert_eq!(
        describe(
            DeviceType::Cover,
            DeviceLimits::default(),
            Some(&json!({ "state": "OPEN", "position": 40 })),
            &[],
        ),
        [
            settable(
                "state",
                FieldValue::Enum {
                    values: vec!["OPEN".into(), "CLOSE".into()]
                }
            ),
            settable("position", numeric(0, 100, Some("%"))),
        ]
    );
    // A sensor that reports a position can't be moved.
    assert_eq!(
        describe(
            DeviceType::Sensor,
            DeviceLimits::default(),
            Some(&json!({ "position": 40 })),
            &[],
        ),
        [observed("position", numeric(0, 100, Some("%")))]
    );
}

#[test]
fn a_thermostat_is_set_to_heat_or_cool_to_a_temperature() {
    let degrees = || FieldValue::Numeric {
        range: None,
        unit: Some("°C".into()),
    };
    assert_eq!(
        describe(
            DeviceType::Climate,
            DeviceLimits::default(),
            Some(&json!({
                "occupied_heating_setpoint": 21,
                "occupied_cooling_setpoint": 25,
            })),
            &[],
        ),
        [
            settable("occupied_heating_setpoint", degrees()),
            settable("occupied_cooling_setpoint", degrees()),
        ]
    );
    assert_eq!(
        describe(
            DeviceType::Climate,
            DeviceLimits::default(),
            Some(&json!({ "current_heating_setpoint": 20.5 })),
            &[],
        ),
        [settable("current_heating_setpoint", degrees())]
    );
}

#[test]
fn a_thermostat_is_set_within_its_own_setpoint_limits_and_modes() {
    let limits = DeviceLimits {
        occupied_heating_setpoint: Some(ValueRange { min: 5, max: 30 }),
        occupied_cooling_setpoint: Some(ValueRange { min: 10, max: 35 }),
        system_modes: Some(vec!["off".into(), "heat".into(), "cool".into()]),
        ..DeviceLimits::default()
    };
    assert_eq!(
        describe(
            DeviceType::Climate,
            limits,
            Some(&json!({
                "local_temperature": 19.5,
                "occupied_heating_setpoint": 21,
                "system_mode": "heat",
            })),
            &[],
        ),
        [
            // Limits name a setpoint before the thermostat first reports it.
            settable("occupied_heating_setpoint", numeric(5, 30, Some("°C"))),
            settable("occupied_cooling_setpoint", numeric(10, 35, Some("°C"))),
            settable(
                "system_mode",
                FieldValue::Enum {
                    values: vec!["off".into(), "heat".into(), "cool".into()]
                }
            ),
            observed(
                "local_temperature",
                FieldValue::Numeric {
                    range: None,
                    unit: Some("°C".into())
                }
            ),
        ]
    );
}

#[test]
fn a_thermostat_that_names_no_modes_has_its_mode_watched_but_not_set() {
    assert_eq!(
        describe(
            DeviceType::Climate,
            DeviceLimits::default(),
            Some(&json!({ "local_temperature": 19.5, "system_mode": "heat" })),
            &[],
        ),
        [
            observed(
                "system_mode",
                FieldValue::Enum {
                    values: vec!["heat".into()]
                }
            ),
            observed(
                "local_temperature",
                FieldValue::Numeric {
                    range: None,
                    unit: Some("°C".into())
                }
            ),
        ]
    );
}
