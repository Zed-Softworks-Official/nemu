use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use uuid::Uuid;

use super::model::{Condition, NeedsAttention, Trigger};
use super::runs::{RunOutcome, SkipReason};
use super::store::{from_json, interact};
use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::db::schema::{automation_runs as runs, automations};
use crate::error::Result;
use crate::members::require_active_member;
use crate::state::Home;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AttentionItem {
    SchedulesPaused {
        since: Option<DateTime<Utc>>,
    },
    RunFailed {
        automation_id: Uuid,
        automation_name: String,
        run_id: Uuid,
        at: DateTime<Utc>,
        outcome: RunOutcome,
    },
    RunSkipped {
        automation_id: Uuid,
        automation_name: String,
        run_id: Uuid,
        at: DateTime<Utc>,
        skip_reason: SkipReason,
    },
    NeedsAttention {
        automation_id: Uuid,
        automation_name: String,
        needs_attention: NeedsAttention,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationAttention {
    pub items: Vec<AttentionItem>,
    pub timezone: Option<String>,
}

pub async fn attention_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<AutomationAttention> {
    let member = require_active_member(auth)?;
    let (rows, latest) = home
        .cache
        .get_or_load(&CacheKey::automation_attention(), || {
            interact(&home.db, |conn| {
                let rows = automations::table
                    .select((
                        automations::id,
                        automations::name,
                        automations::enabled,
                        automations::needs_attention,
                        automations::triggers,
                        automations::conditions,
                    ))
                    .order((
                        diesel::dsl::sql::<diesel::sql_types::Varchar>("lower(name)"),
                        automations::id,
                    ))
                    .load::<AutomationRow>(conn)?;
                Ok((rows, latest_runs(conn)?))
            })
        })
        .await?;
    let timezone = crate::home_timezone::read_at(&home.db, Utc::now())
        .await?
        .timezone;

    let mut items = Vec::new();
    if member.role == "owner" && !home.trustworthy_time.is_trustworthy() {
        let mut schedules = false;
        for row in rows.iter().filter(|row| row.enabled) {
            schedules |= reads_clock(row)?;
        }
        if schedules {
            items.push(AttentionItem::SchedulesPaused {
                since: home.trustworthy_time.untrustworthy_since(),
            });
        }
    }
    let mut run_items = Vec::new();
    for run in latest {
        let Some(position) = rows.iter().position(|row| row.id == run.automation_id) else {
            continue;
        };
        let at = run.finished_at;
        if let Some(item) = run.into_item(rows[position].name.clone())? {
            run_items.push((std::cmp::Reverse(at), position, item));
        }
    }
    run_items.sort_by_key(|(at, position, _)| (*at, *position));
    items.extend(run_items.into_iter().map(|(.., item)| item));
    for row in rows {
        let Some(needs_attention) = row.needs_attention else {
            continue;
        };
        items.push(AttentionItem::NeedsAttention {
            automation_id: row.id,
            automation_name: row.name,
            needs_attention: from_json(needs_attention)?,
        });
    }
    Ok(AutomationAttention { items, timezone })
}

#[derive(Queryable, Serialize, Deserialize)]
struct AutomationRow {
    id: Uuid,
    name: String,
    enabled: bool,
    needs_attention: Option<JsonValue>,
    triggers: JsonValue,
    conditions: JsonValue,
}

fn reads_clock(row: &AutomationRow) -> Result<bool> {
    let triggers: Vec<Trigger> = from_json(row.triggers.clone())?;
    let conditions: Vec<Condition> = from_json(row.conditions.clone())?;
    Ok(triggers
        .iter()
        .any(|trigger| !matches!(trigger, Trigger::State { .. }))
        || conditions
            .iter()
            .any(|condition| !matches!(condition, Condition::State { .. })))
}

#[derive(Serialize, Deserialize)]
struct LatestRun {
    automation_id: Uuid,
    run_id: Uuid,
    finished_at: DateTime<Utc>,
    skip_reason: Option<String>,
    outcome: Option<String>,
}

impl LatestRun {
    fn into_item(self, automation_name: String) -> Result<Option<AttentionItem>> {
        if let Some(reason) = self.skip_reason {
            return Ok(Some(AttentionItem::RunSkipped {
                automation_id: self.automation_id,
                automation_name,
                run_id: self.run_id,
                at: self.finished_at,
                skip_reason: from_json(JsonValue::String(reason))?,
            }));
        }
        let outcome: Option<RunOutcome> = self
            .outcome
            .map(|outcome| from_json(JsonValue::String(outcome)))
            .transpose()?;
        Ok(match outcome {
            Some(outcome @ (RunOutcome::Failed | RunOutcome::PartlyFailed)) => {
                Some(AttentionItem::RunFailed {
                    automation_id: self.automation_id,
                    automation_name,
                    run_id: self.run_id,
                    at: self.finished_at,
                    outcome,
                })
            }
            _ => None,
        })
    }
}

fn latest_runs(conn: &mut PgConnection) -> QueryResult<Vec<LatestRun>> {
    let not_met = "conditionNotMet";
    let latest = runs::table
        .filter(runs::finished_at.is_not_null())
        .filter(
            runs::skip_reason
                .is_null()
                .or(runs::skip_reason.ne(not_met)),
        )
        .distinct_on(runs::automation_id)
        .order((runs::automation_id, runs::due_at.desc(), runs::id.desc()))
        .select((
            runs::automation_id,
            runs::id,
            runs::finished_at,
            runs::skip_reason,
            runs::outcome,
        ))
        .load::<(
            Uuid,
            Uuid,
            Option<DateTime<Utc>>,
            Option<String>,
            Option<String>,
        )>(conn)?
        .into_iter()
        .filter_map(
            |(automation_id, run_id, finished_at, skip_reason, outcome)| {
                Some(LatestRun {
                    automation_id,
                    run_id,
                    finished_at: finished_at?,
                    skip_reason,
                    outcome,
                })
            },
        )
        .collect();
    Ok(latest)
}
