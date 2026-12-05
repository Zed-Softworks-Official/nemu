//! The rules an Automation must meet when it is saved, with the refusal
//! codes of the NEM-410 wire contract. Clients check most of them first; Core
//! checks all of them, so an old or hostile client still gets a clear
//! refusal.

use std::collections::{HashMap, HashSet};

use serde_json::{Value as JsonValue, json};
use uuid::Uuid;

use super::model::{Action, AutomationInput, Condition, StateMatch, TimePoint, Trigger};
use crate::devices::state_fields::is_outlet_field;
use crate::devices::{FieldValue, StateField};
use crate::error::Error;

/// Fixed in code here and in `@nemu/protocol` `AUTOMATION_LIMITS`.
pub const MAX_AUTOMATIONS: usize = 200;
pub const MAX_TRIGGERS: usize = 10;
pub const MAX_CONDITIONS: usize = 10;
pub const MAX_ACTIONS: usize = 25;

const MAX_NAME_CHARS: usize = 100;
const MAX_SUN_OFFSET_MINUTES: i64 = 180;
const MAX_HOLD_MINUTES: i64 = 1440;
const MAX_FIELD_CHARS: usize = 64;
const MAX_PAYLOAD_KEYS: usize = 32;

/// A Device an Automation names, as it is now.
pub(crate) struct KnownDevice {
    pub(crate) name: String,
    pub(crate) fields: Vec<StateField>,
}

/// What the Home has that an Automation may depend on.
pub(crate) struct Context {
    pub(crate) timezone_set: bool,
    pub(crate) location_set: bool,
    /// The Devices the Automation names that exist and are not tombstones.
    pub(crate) devices: HashMap<Uuid, KnownDevice>,
}

/// The Devices `input` names, in order of first mention.
pub(crate) fn device_ids(input: &AutomationInput) -> Vec<Uuid> {
    let triggers = input.triggers.iter().filter_map(|trigger| match trigger {
        Trigger::State { device_id, .. } => Some(*device_id),
        _ => None,
    });
    let conditions = input
        .conditions
        .iter()
        .filter_map(|condition| match condition {
            Condition::State { device_id, .. } => Some(*device_id),
            _ => None,
        });
    let actions = input.actions.iter().map(|action| action.device_id);
    let mut seen = HashSet::new();
    triggers
        .chain(conditions)
        .chain(actions)
        .filter(|id| seen.insert(*id))
        .collect()
}

/// Checks `input` and returns it as Core stores it: the name trimmed, every
/// trigger with an id, and every Device reference with the Device's name.
pub(crate) fn validate(
    mut input: AutomationInput,
    context: &Context,
) -> Result<AutomationInput, Error> {
    check_limits(&input)?;
    input.name = input.name.trim().to_owned();
    check_shape(&input)?;
    if needs_timezone(&input) && !context.timezone_set {
        return Err(Error::bad_request(
            "home_timezone_required",
            "Set the Home timezone before adding a time, sunrise or sunset",
        ));
    }
    if needs_location(&input) && !context.location_set {
        return Err(Error::bad_request(
            "home_location_required",
            "Set the Home location before adding sunrise or sunset",
        ));
    }
    for trigger in &mut input.triggers {
        if let Trigger::State {
            device_id,
            device_name,
            field,
            state_match,
            ..
        } = trigger
        {
            *device_name = Some(observable(context, *device_id, field, state_match)?);
        }
        trigger.id_mut().get_or_insert_with(Uuid::new_v4);
    }
    for condition in &mut input.conditions {
        if let Condition::State {
            device_id,
            device_name,
            field,
            state_match,
        } = condition
        {
            *device_name = Some(observable(context, *device_id, field, state_match)?);
        }
    }
    for action in &mut input.actions {
        action.device_name = Some(settable(context, action)?);
    }
    Ok(input)
}

fn check_limits(input: &AutomationInput) -> Result<(), Error> {
    let too_many = |code: &str, what: &str, limit: usize| {
        Error::bad_request(code, format!("An Automation has at most {limit} {what}"))
            .with_details(Some(json!({ "limit": limit })))
    };
    if input.triggers.len() > MAX_TRIGGERS {
        return Err(too_many("too_many_triggers", "triggers", MAX_TRIGGERS));
    }
    if input.conditions.len() > MAX_CONDITIONS {
        return Err(too_many(
            "too_many_conditions",
            "conditions",
            MAX_CONDITIONS,
        ));
    }
    if input.actions.len() > MAX_ACTIONS {
        return Err(too_many("too_many_actions", "actions", MAX_ACTIONS));
    }
    Ok(())
}

fn invalid(message: &str) -> Error {
    Error::bad_request("automation_invalid", message)
}

fn check_shape(input: &AutomationInput) -> Result<(), Error> {
    let name_chars = input.name.chars().count();
    if name_chars == 0 || name_chars > MAX_NAME_CHARS {
        return Err(invalid("An Automation's name is 1 to 100 characters"));
    }
    if input.triggers.is_empty() {
        return Err(invalid("An Automation needs a trigger"));
    }
    if input.actions.is_empty() {
        return Err(invalid("An Automation needs an action"));
    }
    let mut trigger_ids = HashSet::new();
    for trigger in &input.triggers {
        if let Some(id) = trigger.id()
            && !trigger_ids.insert(id)
        {
            return Err(invalid("Two triggers have the same id"));
        }
        match trigger {
            Trigger::Time { weekdays, .. } => check_weekdays(weekdays)?,
            Trigger::OneOff { .. } => {}
            Trigger::Sun { offset_minutes, .. } => check_offset(*offset_minutes)?,
            Trigger::State {
                field,
                state_match,
                hold_minutes,
                ..
            } => {
                check_field(field)?;
                check_match(state_match)?;
                if hold_minutes.is_some_and(|hold| !(1..=MAX_HOLD_MINUTES).contains(&hold)) {
                    return Err(invalid("A hold is 1 to 1440 minutes"));
                }
            }
        }
    }
    for condition in &input.conditions {
        match condition {
            Condition::TimeWindow { start, end } => {
                for point in [start, end] {
                    if let TimePoint::Sun { offset_minutes, .. } = point {
                        check_offset(*offset_minutes)?;
                    }
                }
                if matches!((start, end), (TimePoint::Time { time: a }, TimePoint::Time { time: b }) if a == b)
                {
                    return Err(invalid("A time window needs two different times"));
                }
            }
            Condition::Weekdays { weekdays } => check_weekdays(weekdays)?,
            Condition::State {
                field, state_match, ..
            } => {
                check_field(field)?;
                check_match(state_match)?;
            }
        }
    }
    for action in &input.actions {
        let keys = action.payload.len();
        if keys == 0 || keys > MAX_PAYLOAD_KEYS {
            return Err(invalid("An action sets 1 to 32 values"));
        }
        if action.payload.keys().any(String::is_empty) {
            return Err(invalid("An action names each value it sets"));
        }
        if action.payload.values().any(has_toggle) {
            return Err(invalid("Actions set absolute values, never a toggle"));
        }
        // A strip takes one outlet per Command (`state_fields::command_payload`).
        if keys > 1 && action.payload.keys().any(|field| is_outlet_field(field)) {
            return Err(invalid("An action sets one outlet of a strip on its own"));
        }
    }
    Ok(())
}

fn check_weekdays(weekdays: &[super::model::Weekday]) -> Result<(), Error> {
    let unique: HashSet<_> = weekdays.iter().collect();
    if weekdays.is_empty() || unique.len() != weekdays.len() {
        return Err(invalid(
            "Choose each weekday at most once, and at least one",
        ));
    }
    Ok(())
}

fn check_offset(offset_minutes: i64) -> Result<(), Error> {
    if offset_minutes.abs() > MAX_SUN_OFFSET_MINUTES {
        return Err(invalid("A sunrise or sunset offset is at most 180 minutes"));
    }
    Ok(())
}

fn check_field(field: &str) -> Result<(), Error> {
    let chars = field.chars().count();
    if chars == 0 || chars > MAX_FIELD_CHARS {
        return Err(invalid("A state field name is 1 to 64 characters"));
    }
    Ok(())
}

fn check_match(state_match: &StateMatch) -> Result<(), Error> {
    match state_match {
        StateMatch::Equals { value } if !is_scalar(value) => {
            Err(invalid("A state matches a string, number or boolean"))
        }
        _ => Ok(()),
    }
}

fn is_scalar(value: &JsonValue) -> bool {
    value.is_string() || value.is_number() || value.is_boolean()
}

fn has_toggle(value: &JsonValue) -> bool {
    match value {
        JsonValue::String(text) => text.eq_ignore_ascii_case("toggle"),
        JsonValue::Array(items) => items.iter().any(has_toggle),
        JsonValue::Object(fields) => fields.values().any(has_toggle),
        _ => false,
    }
}

fn needs_timezone(input: &AutomationInput) -> bool {
    input
        .triggers
        .iter()
        .any(|trigger| !matches!(trigger, Trigger::State { .. }))
        || input
            .conditions
            .iter()
            .any(|condition| !matches!(condition, Condition::State { .. }))
}

/// Whether `input` uses sunrise or sunset anywhere.
pub(crate) fn needs_location(input: &AutomationInput) -> bool {
    input
        .triggers
        .iter()
        .any(|trigger| matches!(trigger, Trigger::Sun { .. }))
        || input.conditions.iter().any(|condition| {
            matches!(condition, Condition::TimeWindow { start, end }
                if matches!(start, TimePoint::Sun { .. }) || matches!(end, TimePoint::Sun { .. }))
        })
}

fn known(context: &Context, device_id: Uuid) -> Result<&KnownDevice, Error> {
    context.devices.get(&device_id).ok_or_else(|| {
        Error::bad_request("device_not_found", "That Device is not in this Home")
            .with_details(Some(json!({ "deviceId": device_id })))
    })
}

/// The Device's name, when it reports `field` and `state_match` can compare
/// its values: `above` and `below` only a number.
fn observable(
    context: &Context,
    device_id: Uuid,
    field: &str,
    state_match: &StateMatch,
) -> Result<String, Error> {
    let device = known(context, device_id)?;
    let details = Some(json!({ "deviceId": device_id, "field": field }));
    let Some(known) = device
        .fields
        .iter()
        .find(|known| known.name == field && known.observable)
    else {
        return Err(Error::bad_request(
            "field_not_observable",
            format!("{} does not report {field}", device.name),
        )
        .with_details(details));
    };
    let threshold = matches!(
        state_match,
        StateMatch::Above { .. } | StateMatch::Below { .. }
    );
    if threshold && !matches!(known.value, FieldValue::Numeric { .. }) {
        return Err(Error::bad_request(
            "field_not_numeric",
            format!(
                "{}'s {field} is not a number, so it has no above or below",
                device.name
            ),
        )
        .with_details(details));
    }
    Ok(device.name.clone())
}

/// The Device's name, when it accepts every value the action sets.
fn settable(context: &Context, action: &Action) -> Result<String, Error> {
    let device = known(context, action.device_id)?;
    for (field, value) in &action.payload {
        let details = Some(json!({ "deviceId": action.device_id, "field": field }));
        let Some(known) = device
            .fields
            .iter()
            .find(|known| &known.name == field && known.settable)
        else {
            return Err(Error::bad_request(
                "field_not_settable",
                format!("{} cannot be set to change {field}", device.name),
            )
            .with_details(details));
        };
        if !allowed(&known.value, value) {
            return Err(Error::bad_request(
                "value_not_allowed",
                format!("{} does not accept that {field}", device.name),
            )
            .with_details(details));
        }
    }
    Ok(device.name.clone())
}

fn allowed(field: &FieldValue, value: &JsonValue) -> bool {
    match field {
        FieldValue::Boolean => value.is_boolean(),
        FieldValue::Enum { values } => value
            .as_str()
            .is_some_and(|value| values.iter().any(|allowed| allowed == value)),
        FieldValue::Numeric { range, .. } => value.as_f64().is_some_and(|number| {
            range.is_none_or(|range| range.min as f64 <= number && number <= range.max as f64)
        }),
    }
}
