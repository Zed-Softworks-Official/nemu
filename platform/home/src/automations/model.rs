//! Automations as clients send and read them, and as Core stores them: the
//! shapes of `@nemu/protocol` `automations.ts` (NEM-410 wire contract).
//!
//! One type serves input, output and storage. A client may leave out a
//! trigger `id` and every `deviceName`; Core fills them in when it saves, so
//! what it stores and sends always has them.

use chrono::{DateTime, NaiveDate, NaiveTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value as JsonValue};
use uuid::Uuid;

/// A local time of day in the Home timezone, `HH:MM` on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTime(pub NaiveTime);

impl Serialize for LocalTime {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0.format("%H:%M"))
    }
}

impl<'de> Deserialize<'de> for LocalTime {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let well_formed = text.len() == 5 && text.as_bytes()[2] == b':';
        well_formed
            .then(|| NaiveTime::parse_from_str(&text, "%H:%M").ok())
            .flatten()
            .map(Self)
            .ok_or_else(|| serde::de::Error::custom("a time of day is HH:MM"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Weekday {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SunEvent {
    Sunrise,
    Sunset,
}

impl From<Weekday> for chrono::Weekday {
    fn from(weekday: Weekday) -> Self {
        match weekday {
            Weekday::Mon => Self::Mon,
            Weekday::Tue => Self::Tue,
            Weekday::Wed => Self::Wed,
            Weekday::Thu => Self::Thu,
            Weekday::Fri => Self::Fri,
            Weekday::Sat => Self::Sat,
            Weekday::Sun => Self::Sun,
        }
    }
}

impl From<SunEvent> for super::schedule::SunEvent {
    fn from(event: SunEvent) -> Self {
        match event {
            SunEvent::Sunrise => Self::Sunrise,
            SunEvent::Sunset => Self::Sunset,
        }
    }
}

/// How a State trigger or condition compares a Device state field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StateMatch {
    /// A string, number or boolean.
    Equals {
        value: JsonValue,
    },
    Above {
        threshold: f64,
    },
    Below {
        threshold: f64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TriggerKind {
    Time,
    OneOff,
    Sun,
    State,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Trigger {
    Time {
        #[serde(default)]
        id: Option<Uuid>,
        time: LocalTime,
        weekdays: Vec<Weekday>,
    },
    OneOff {
        #[serde(default)]
        id: Option<Uuid>,
        date: NaiveDate,
        time: LocalTime,
    },
    Sun {
        #[serde(default)]
        id: Option<Uuid>,
        event: SunEvent,
        offset_minutes: i64,
    },
    State {
        #[serde(default)]
        id: Option<Uuid>,
        device_id: Uuid,
        #[serde(default)]
        device_name: Option<String>,
        field: String,
        #[serde(rename = "match")]
        state_match: StateMatch,
        #[serde(default)]
        hold_minutes: Option<i64>,
    },
}

impl Trigger {
    pub fn kind(&self) -> TriggerKind {
        match self {
            Self::Time { .. } => TriggerKind::Time,
            Self::OneOff { .. } => TriggerKind::OneOff,
            Self::Sun { .. } => TriggerKind::Sun,
            Self::State { .. } => TriggerKind::State,
        }
    }

    pub fn id(&self) -> Option<Uuid> {
        match self {
            Self::Time { id, .. }
            | Self::OneOff { id, .. }
            | Self::Sun { id, .. }
            | Self::State { id, .. } => *id,
        }
    }

    pub(crate) fn id_mut(&mut self) -> &mut Option<Uuid> {
        match self {
            Self::Time { id, .. }
            | Self::OneOff { id, .. }
            | Self::Sun { id, .. }
            | Self::State { id, .. } => id,
        }
    }
}

/// One end of a time window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TimePoint {
    Time {
        time: LocalTime,
    },
    Sun {
        event: SunEvent,
        offset_minutes: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Condition {
    TimeWindow {
        start: TimePoint,
        end: TimePoint,
    },
    Weekdays {
        weekdays: Vec<Weekday>,
    },
    State {
        device_id: Uuid,
        #[serde(default)]
        device_name: Option<String>,
        field: String,
        #[serde(rename = "match")]
        state_match: StateMatch,
    },
}

/// A Command to one Device: absolute values, in a direct Command's form.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub device_id: Uuid,
    #[serde(default)]
    pub device_name: Option<String>,
    pub payload: Map<String, JsonValue>,
}

/// A whole Automation as a client creates or replaces it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AutomationInput {
    pub name: String,
    pub enabled: bool,
    pub triggers: Vec<Trigger>,
    #[serde(default)]
    pub conditions: Vec<Condition>,
    pub actions: Vec<Action>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedDevice {
    pub device_id: Uuid,
    pub device_name: String,
}

/// Why an Automation skips its runs until someone edits it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum NeedsAttention {
    DeviceRemoved { devices: Vec<RemovedDevice> },
    HomeLocationMissing,
}

/// Who made a change, as Core recorded it then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRef {
    pub account_id: String,
    /// Display name, else email.
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: Uuid,
    pub name: String,
    pub enabled: bool,
    pub needs_attention: Option<NeedsAttention>,
    pub created_by: Option<AccountRef>,
    pub last_edited_by: Option<AccountRef>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub triggers: Vec<Trigger>,
    pub conditions: Vec<Condition>,
    pub actions: Vec<Action>,
}

/// An Automation run, in brief, for the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunSummary {
    pub id: Uuid,
    pub due_at: DateTime<Utc>,
    pub ran_at: Option<DateTime<Utc>>,
    pub result: String,
    pub skip_reason: Option<String>,
    pub outcome: Option<String>,
}

/// One list entry. `getAutomation` has the rest.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSummary {
    pub id: Uuid,
    pub name: String,
    pub enabled: bool,
    pub needs_attention: Option<NeedsAttention>,
    pub trigger_kinds: Vec<TriggerKind>,
    pub first_trigger: Trigger,
    pub condition_count: usize,
    pub action_count: usize,
    pub last_run: Option<AutomationRunSummary>,
    pub updated_at: DateTime<Utc>,
}

/// The `automation` reply body.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AutomationReply {
    pub automation: Automation,
}

/// The `automations` reply body.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AutomationList {
    pub automations: Vec<AutomationSummary>,
}

/// The `automationDeleted` reply body.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationDeleted {
    pub automation_id: Uuid,
}
