
use chrono::{DateTime, Utc};
use serde_json::Value as JsonValue;
use tracing::warn;
use uuid::Uuid;

use super::model::{Automation, Condition, StateMatch, TimePoint};
use super::schedule::{self, HomeLocation, SunTime, TimeWindow, WindowEdge};
use super::store::interact;
use crate::capabilities::Availability;
use crate::capabilities::home_calendar::TimezonePeriod;
use crate::devices::state_fields;
use crate::state::Home;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConditionCheck {
    Met,
    NotMet,
    Unavailable,
}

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
    let reads_the_clock = matches!(
        condition,
        Condition::TimeWindow { .. } | Condition::Weekdays { .. }
    );
    if reads_the_clock && !home.trustworthy_time.is_trustworthy() {
        return ConditionCheck::Unavailable;
    }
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
            .map(|today| weekdays.iter().any(|day| today == (*day).into())),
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
            event: *event,
            offset_minutes: i32::try_from(*offset_minutes).unwrap_or(0),
        }),
    }
}
