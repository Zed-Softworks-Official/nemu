
use chrono::{DateTime, NaiveDate, NaiveTime, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value as JsonValue};
use uuid::Uuid;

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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StateMatch {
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub device_id: Uuid,
    #[serde(default)]
    pub device_name: Option<String>,
    pub payload: Map<String, JsonValue>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum NeedsAttention {
    DeviceRemoved { devices: Vec<RemovedDevice> },
    HomeLocationMissing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRef {
    pub account_id: String,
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

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AutomationReply {
    pub automation: Automation,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AutomationList {
    pub automations: Vec<AutomationSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationDeleted {
    pub automation_id: Uuid,
}
