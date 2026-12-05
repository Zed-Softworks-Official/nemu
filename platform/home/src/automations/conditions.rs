//! Automation conditions, checked when a trigger fires (Run now skips
//! them): a time window and weekdays in the Home timezone, and a Device
//! state field's current value. Every condition must hold. One Core can't
//! check, because its Device or field has no value or the Home has no
//! timezone or location for it, is unavailable, never met.

use chrono::{DateTime, Utc};
use serde_json::Value as JsonValue;
use tracing::warn;
use uuid::Uuid;

use super::model::{self, Automation, Condition, StateMatch, TimePoint};
use super::schedule::{self, HomeLocation, SunTime, TimeWindow, WindowEdge};
use super::store::interact;
use crate::capabilities::Availability;
use crate::capabilities::home_calendar::TimezonePeriod;
use crate::devices::state_fields;
use crate::state::Home;

/// Whether every Automation condition holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConditionCheck {
    Met,
    /// A condition didn't hold: skipped as `conditionNotMet`.
    NotMet,
    /// A condition's Device or field had no value: skipped as
    /// `conditionUnavailable`.
    Unavailable,
}

/// Whether `value` matches: an equal value (numbers by value), or a number
/// above or below the threshold.
pub(crate) fn matches(state_match: &StateMatch, value: &JsonValue) -> bool {
    match state_match {
        StateMatch::Equals { value: expected } => match (expected.as_f64(), value.as_f64()) {
            (Some(expected), Some(value)) => expected == value,
            _ => expected == value,
        },
        StateMatch::Above { threshold } => value.as_f64().is_some_and(|value| value > *threshold),
        StateMatch::Below { threshold } => value.as_f64().is_some_and(|value| value < *threshold),
    }
}

/// Checks every condition at `now`. A condition that is unavailable wins
/// over one that is not met, so the run says why Core couldn't tell.
pub(crate) async fn evaluate(
    home: &Home,
    automation: &Automation,
    now: DateTime<Utc>,
) -> ConditionCheck {
    if automation.conditions.is_empty() {
        return ConditionCheck::Met;
    }
    let calendar = match Calendar::load(home).await {
        Ok(calendar) => calendar,
        Err(error) => {
            warn!(?error, "could not read the Home timezone and location");
            return ConditionCheck::Unavailable;
        }
    };
    let mut check = ConditionCheck::Met;
    for condition in &automation.conditions {
        match condition_check(home, &calendar, condition, now).await {
            ConditionCheck::Met => {}
            ConditionCheck::Unavailable => return ConditionCheck::Unavailable,
            ConditionCheck::NotMet => check = ConditionCheck::NotMet,
        }
    }
    check
}

/// The Home timezone history and location the time conditions read.
struct Calendar {
    periods: Vec<TimezonePeriod>,
    location: Option<HomeLocation>,
}

impl Calendar {
    async fn load(home: &Home) -> crate::error::Result<Self> {
        interact(&home.db, |conn| {
            let periods = crate::home_timezone::load_periods(conn)?;
            let location = crate::home_location::load(conn)?.map(|at| HomeLocation {
                latitude: at.latitude,
                longitude: at.longitude,
            });
            Ok(Self { periods, location })
        })
        .await
    }
}

async fn condition_check(
    home: &Home,
    calendar: &Calendar,
    condition: &Condition,
    now: DateTime<Utc>,
) -> ConditionCheck {
    let held = match condition {
        Condition::TimeWindow { start, end } => {
            let window = TimeWindow {
                start: window_edge(start),
                end: window_edge(end),
            };
            schedule::in_window(&window, &calendar.periods, calendar.location, now).ok()
        }
        Condition::Weekdays { weekdays } => schedule::weekday_at(&calendar.periods, now)
            .ok()
            .map(|today| weekdays.iter().any(|day| weekday(*day) == today)),
        Condition::State {
            device_id,
            field,
            state_match,
            ..
        } => current_value(home, *device_id, field)
            .await
            .map(|value| matches(state_match, &value)),
    };
    match held {
        Some(true) => ConditionCheck::Met,
        Some(false) => ConditionCheck::NotMet,
        None => ConditionCheck::Unavailable,
    }
}

/// The value the Device's `field` has now, or `None` when the Device is
/// offline or the field has no value: from its reported state, else from
/// its canonical Capabilities.
async fn current_value(home: &Home, device_id: Uuid, field: &str) -> Option<JsonValue> {
    if home.state_cache.online_status(device_id) == Some(false) {
        return None;
    }
    if let Some(value) = home
        .state_cache
        .get_state(device_id)
        .and_then(|state| state_fields::field_values(&state).remove(field))
    {
        return Some(value);
    }
    let device = home.registry.get(device_id).await?;
    home.capabilities
        .snapshot()
        .capabilities
        .iter()
        .filter(|capability| {
            capability.device.protocol == device.protocol
                && capability.device.external_id == device.external_id
                && matches!(capability.availability, Availability::Available)
                && state_fields::capability_field_name(capability) == field
        })
        .find_map(state_fields::capability_reading)
        .map(JsonValue::from)
}

fn window_edge(point: &TimePoint) -> WindowEdge {
    match point {
        TimePoint::Time { time } => WindowEdge::At(time.0),
        TimePoint::Sun {
            event,
            offset_minutes,
        } => WindowEdge::Sun(SunTime {
            event: match event {
                model::SunEvent::Sunrise => schedule::SunEvent::Sunrise,
                model::SunEvent::Sunset => schedule::SunEvent::Sunset,
            },
            offset_minutes: i32::try_from(*offset_minutes).unwrap_or(0),
        }),
    }
}

fn weekday(day: model::Weekday) -> chrono::Weekday {
    match day {
        model::Weekday::Mon => chrono::Weekday::Mon,
        model::Weekday::Tue => chrono::Weekday::Tue,
        model::Weekday::Wed => chrono::Weekday::Wed,
        model::Weekday::Thu => chrono::Weekday::Thu,
        model::Weekday::Fri => chrono::Weekday::Fri,
        model::Weekday::Sat => chrono::Weekday::Sat,
        model::Weekday::Sun => chrono::Weekday::Sun,
    }
}
