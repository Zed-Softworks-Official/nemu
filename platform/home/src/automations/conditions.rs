//! Automation conditions, checked when a trigger fires (Run now skips them).
//!
//! The State-trigger ticket (NEM-419) evaluates time windows, weekdays and
//! Device state here. Until then an Automation with any condition is "not
//! met", so the Home never acts on a condition it can't check.

use chrono::{DateTime, Utc};

use super::model::Automation;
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

pub(crate) async fn evaluate(
    _home: &Home,
    automation: &Automation,
    _now: DateTime<Utc>,
) -> ConditionCheck {
    if automation.conditions.is_empty() {
        ConditionCheck::Met
    } else {
        ConditionCheck::NotMet
    }
}
