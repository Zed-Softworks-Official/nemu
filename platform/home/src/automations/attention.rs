//! The attention summary (NEM-422): what about the Home's Automations needs
//! someone to look, for the dashboard and mobile banners.
//!
//! Every Membership sees each Automation's latest failed or skipped run and
//! every Automation with a needs-attention reason. Owners also see that
//! schedules are paused while the clock isn't trustworthy (ADR-0048).

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::Serialize;
use serde_json::Value as JsonValue;
use uuid::Uuid;

use super::model::NeedsAttention;
use super::runs::{RunOutcome, SkipReason};
use super::store::interact;
use crate::caller::AuthenticatedClient;
use crate::db::schema::{automation_runs as runs, automations};
use crate::error::{Error, Result};
use crate::members::require_active_member;
use crate::state::Home;

/// One thing that needs attention.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AttentionItem {
    /// Time triggers are paused: the clock isn't trustworthy. Owners only.
    SchedulesPaused { since: Option<DateTime<Utc>> },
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

/// The `automationAttention` reply body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationAttention {
    pub items: Vec<AttentionItem>,
}

/// The summary for the caller: schedules paused first (Owners only), then
/// runs newest first, then Automations needing attention by name.
pub async fn attention_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<AutomationAttention> {
    let member = require_active_member(home, auth).await?;
    let (rows, latest) = interact(&home.db, |conn| {
        let rows = automations::table
            .select((
                automations::id,
                automations::name,
                automations::needs_attention,
            ))
            .order((
                diesel::dsl::sql::<diesel::sql_types::Varchar>("lower(name)"),
                automations::id,
            ))
            .load::<(Uuid, String, Option<JsonValue>)>(conn)?;
        Ok((rows, latest_runs(conn)?))
    })
    .await?;

    let mut items = Vec::new();
    if member.role == "owner" && !home.trustworthy_time.is_trustworthy() {
        items.push(AttentionItem::SchedulesPaused {
            since: home.trustworthy_time.untrustworthy_since(),
        });
    }
    let name_of = |automation_id: Uuid| {
        rows.iter()
            .find(|(id, ..)| *id == automation_id)
            .map(|(_, name, _)| name.clone())
    };
    // Newest first; the query read them that way already.
    for run in latest {
        let Some(automation_name) = name_of(run.automation_id) else {
            continue;
        };
        if let Some(item) = run.into_item(automation_name)? {
            items.push(item);
        }
    }
    for (automation_id, automation_name, needs_attention) in rows {
        let Some(needs_attention) = needs_attention else {
            continue;
        };
        items.push(AttentionItem::NeedsAttention {
            automation_id,
            automation_name,
            needs_attention: from_json(needs_attention)?,
        });
    }
    Ok(AutomationAttention { items })
}

/// An Automation's latest finished run, leaving out runs skipped because a
/// condition wasn't met: that is the Automation working as set.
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

/// Each Automation's latest finished run, newest first. A skipped run's
/// `finished_at` is its due time.
fn latest_runs(conn: &mut PgConnection) -> QueryResult<Vec<LatestRun>> {
    let not_met = "conditionNotMet";
    let mut latest = runs::table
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
        .collect::<Vec<_>>();
    latest.sort_by_key(|run| std::cmp::Reverse(run.finished_at));
    Ok(latest)
}

fn from_json<T: serde::de::DeserializeOwned>(value: JsonValue) -> Result<T> {
    serde_json::from_value(value).map_err(|error| {
        Error::internal(format!(
            "a stored Automation does not read back for the attention summary: {error}"
        ))
    })
}
