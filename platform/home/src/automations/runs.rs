//! Automation runs (NEM-417): sending an Automation's actions, recording the
//! run, and reading the runs back.
//!
//! A run sends every action at once through the single Command executor,
//! with no retries. Each Command's ledger id names the Automation, the run
//! and the action's position. The run stays `pending` until every Command
//! has a final outcome from the ledger, then becomes final and is pushed as
//! `automationRunFinished`.

use chrono::{DateTime, Duration, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value as JsonValue;
use tokio::sync::broadcast::{self, error::RecvError};
use tracing::warn;
use uuid::Uuid;

use super::engine::FIRST_RUN_DEPTH;
use super::model::{AccountRef, Automation, NeedsAttention, TriggerKind};
use super::store::{self, account_ref, interact};
use crate::caller::AuthenticatedClient;
use crate::commands::{CommandError, FinalCommandOutcome, execute_set};
use crate::db::schema::automation_runs as runs;
use crate::devices::command_payload;
use crate::error::{Error, Result};
use crate::events::DeviceEvent;
use crate::ledger::{self, CommandOutcome};
use crate::members::require_active_member;
use crate::state::{DbPool, Home};

/// Runs are kept this long ...
pub const RUN_RETENTION_DAYS: i64 = 30;
/// ... and at most this many per Automation.
pub const MAX_RUNS_PER_AUTOMATION: i64 = 200;
/// The most runs one `listAutomationRuns` page carries.
pub const MAX_RUNS_PAGE: u8 = 10;

/// What started a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RunStartedBy {
    Trigger {
        trigger_id: Uuid,
        trigger_kind: TriggerKind,
    },
    RunNow {
        membership_id: String,
        by: Option<AccountRef>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunResult {
    OnTime,
    Late,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    ConditionNotMet,
    ConditionUnavailable,
    Missed,
    ChainDepthCap,
    RateCap,
    DeviceRemoved,
    HomeLocationMissing,
}

impl From<&NeedsAttention> for SkipReason {
    fn from(reason: &NeedsAttention) -> Self {
        match reason {
            NeedsAttention::DeviceRemoved { .. } => Self::DeviceRemoved,
            NeedsAttention::HomeLocationMissing => Self::HomeLocationMissing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunOutcome {
    Pending,
    Succeeded,
    PartlyFailed,
    Failed,
}

/// One action of a run: the Command sent for it and that Command's outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAction {
    pub position: usize,
    pub device_id: Uuid,
    pub device_name: String,
    pub command_id: String,
    /// The ledger's Command outcome, snake_case (`pending_dispatch`).
    pub outcome: String,
    pub error_code: Option<String>,
}

impl RunAction {
    fn is_final(&self) -> bool {
        CommandOutcome::parse(&self.outcome).is_some_and(is_final)
    }

    fn settle(&mut self, outcome: CommandOutcome, error_code: Option<String>) {
        self.outcome = outcome.as_str().to_string();
        self.error_code = error_code;
    }
}

fn is_final(outcome: CommandOutcome) -> bool {
    matches!(
        outcome,
        CommandOutcome::Confirmed
            | CommandOutcome::Rejected
            | CommandOutcome::Failed
            | CommandOutcome::Unconfirmed
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: Uuid,
    pub automation_id: Uuid,
    pub started_by: RunStartedBy,
    pub chain_depth: u8,
    pub due_at: DateTime<Utc>,
    pub ran_at: Option<DateTime<Utc>>,
    pub result: RunResult,
    pub skip_reason: Option<SkipReason>,
    pub outcome: Option<RunOutcome>,
    pub actions: Vec<RunAction>,
    pub finished_at: Option<DateTime<Utc>>,
}

impl AutomationRun {
    fn all_final(&self) -> bool {
        self.actions.iter().all(RunAction::is_final)
    }

    /// Ends a run whose every action is final: succeeded when every Command
    /// was confirmed, failed when none was, partly failed otherwise.
    fn finish(&mut self, now: DateTime<Utc>) {
        let confirmed = self
            .actions
            .iter()
            .filter(|action| action.outcome == CommandOutcome::Confirmed.as_str())
            .count();
        self.outcome = Some(if confirmed == self.actions.len() {
            RunOutcome::Succeeded
        } else if confirmed == 0 {
            RunOutcome::Failed
        } else {
            RunOutcome::PartlyFailed
        });
        self.finished_at = Some(now);
    }
}

/// The `automationRun` reply body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationRunReply {
    pub run: AutomationRun,
}

/// The `automationRuns` reply body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunsPage {
    pub automation_id: Uuid,
    pub runs: Vec<AutomationRun>,
    pub next_cursor: Option<String>,
}

/// A `listAutomationRuns` page size, 1–[`MAX_RUNS_PAGE`]. Anything else
/// does not read, so the request answers `protocol_mismatch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunsPageLimit(u8);

impl<'de> Deserialize<'de> for RunsPageLimit {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let limit = u8::deserialize(deserializer)?;
        if (1..=MAX_RUNS_PAGE).contains(&limit) {
            Ok(Self(limit))
        } else {
            Err(serde::de::Error::custom(format!(
                "a runs page holds 1 to {MAX_RUNS_PAGE} runs"
            )))
        }
    }
}

/// The Command ledger id of a run's action: deterministic, so a retry
/// after a crash finds the same Command.
pub fn command_id(automation_id: Uuid, run_id: Uuid, position: usize) -> String {
    format!("automation:{automation_id}:{run_id}:{position}")
}

#[derive(Debug, Clone, Queryable, Selectable, Insertable)]
#[diesel(table_name = runs)]
#[diesel(check_for_backend(diesel::pg::Pg))]
struct RunRow {
    id: Uuid,
    automation_id: Uuid,
    started_by: JsonValue,
    chain_depth: i16,
    due_at: DateTime<Utc>,
    ran_at: Option<DateTime<Utc>>,
    result: String,
    skip_reason: Option<String>,
    outcome: Option<String>,
    actions: JsonValue,
    finished_at: Option<DateTime<Utc>>,
}

impl RunRow {
    fn of(run: &AutomationRun) -> Result<Self> {
        Ok(Self {
            id: run.id,
            automation_id: run.automation_id,
            started_by: to_json(&run.started_by)?,
            chain_depth: i16::from(run.chain_depth),
            due_at: run.due_at,
            ran_at: run.ran_at,
            result: wire_name(&run.result)?,
            skip_reason: run.skip_reason.as_ref().map(wire_name).transpose()?,
            outcome: run.outcome.as_ref().map(wire_name).transpose()?,
            actions: to_json(&run.actions)?,
            finished_at: run.finished_at,
        })
    }

    fn into_run(self) -> Result<AutomationRun> {
        Ok(AutomationRun {
            id: self.id,
            automation_id: self.automation_id,
            started_by: from_json(self.started_by)?,
            chain_depth: u8::try_from(self.chain_depth).unwrap_or(u8::MAX),
            due_at: self.due_at,
            ran_at: self.ran_at,
            result: from_json(JsonValue::String(self.result))?,
            skip_reason: self
                .skip_reason
                .map(|reason| from_json(JsonValue::String(reason)))
                .transpose()?,
            outcome: self
                .outcome
                .map(|outcome| from_json(JsonValue::String(outcome)))
                .transpose()?,
            actions: from_json(self.actions)?,
            finished_at: self.finished_at,
        })
    }
}

/// Runs the Automation's actions now, whoever presses it: conditions are
/// skipped, a disabled Automation still runs, and one that needs attention
/// records a skipped run with that reason.
pub async fn run_now_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
) -> Result<AutomationRunReply> {
    let member = require_active_member(home, auth).await?;
    let automation = load(home, automation_id)
        .await?
        .ok_or_else(store::not_found)?;
    let started_by = RunStartedBy::RunNow {
        membership_id: member.id.to_string(),
        by: account_ref(&member),
    };
    let now = home.automations.now();
    let run = match &automation.needs_attention {
        Some(reason) => {
            skip(
                home,
                automation_id,
                started_by,
                now,
                FIRST_RUN_DEPTH,
                reason.into(),
            )
            .await?
        }
        None => {
            run(
                home,
                &automation,
                started_by,
                now,
                now,
                FIRST_RUN_DEPTH,
                RunResult::OnTime,
            )
            .await?
        }
    };
    Ok(AutomationRunReply { run })
}

/// A page of the Automation's runs, newest first.
pub async fn list_runs_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
    cursor: Option<String>,
    limit: Option<RunsPageLimit>,
) -> Result<AutomationRunsPage> {
    require_active_member(home, auth).await?;
    let after = cursor.as_deref().map(parse_cursor).transpose()?;
    let limit = i64::from(limit.map_or(MAX_RUNS_PAGE, |limit| limit.0));
    let (exists, rows) = interact(&home.db, move |conn| {
        if store::find(conn, automation_id)?.is_none() {
            return Ok((false, Vec::new()));
        }
        let mut query = runs::table
            .filter(runs::automation_id.eq(automation_id))
            .select(RunRow::as_select())
            .order((runs::due_at.desc(), runs::id.desc()))
            .limit(limit + 1)
            .into_boxed();
        if let Some((due_at, id)) = after {
            query = query.filter(
                runs::due_at
                    .lt(due_at)
                    .or(runs::due_at.eq(due_at).and(runs::id.lt(id))),
            );
        }
        Ok((true, query.load::<RunRow>(conn)?))
    })
    .await?;
    if !exists {
        return Err(store::not_found());
    }
    let more = rows.len() as i64 > limit;
    let runs = rows
        .into_iter()
        .take(limit as usize)
        .map(RunRow::into_run)
        .collect::<Result<Vec<_>>>()?;
    let next_cursor = more
        .then(|| runs.last().map(|run| cursor_of(run.due_at, run.id)))
        .flatten();
    Ok(AutomationRunsPage {
        automation_id,
        runs,
        next_cursor,
    })
}

fn cursor_of(due_at: DateTime<Utc>, id: Uuid) -> String {
    format!("{}.{id}", due_at.timestamp_micros())
}

fn parse_cursor(cursor: &str) -> Result<(DateTime<Utc>, Uuid)> {
    cursor
        .split_once('.')
        .and_then(|(micros, id)| {
            let due_at = DateTime::from_timestamp_micros(micros.parse().ok()?)?;
            Some((due_at, Uuid::parse_str(id).ok()?))
        })
        .ok_or_else(|| {
            Error::bad_request(
                "invalid_cursor",
                "That runs cursor is not one this Controller gave",
            )
        })
}

/// Prunes runs older than [`RUN_RETENTION_DAYS`] and all but each
/// Automation's newest [`MAX_RUNS_PER_AUTOMATION`], at the engine's time.
pub async fn sweep_runs(home: &Home) -> Result<()> {
    let cutoff = home.automations.now() - Duration::days(RUN_RETENTION_DAYS);
    interact(&home.db, move |conn| {
        diesel::delete(runs::table.filter(runs::due_at.lt(cutoff))).execute(conn)?;
        diesel::sql_query(
            "DELETE FROM automation_runs AS run USING (
                 SELECT id, row_number() OVER (
                     PARTITION BY automation_id ORDER BY due_at DESC, id DESC
                 ) AS place
                 FROM automation_runs
             ) AS ranked
             WHERE run.id = ranked.id AND ranked.place > $1",
        )
        .bind::<diesel::sql_types::BigInt, _>(MAX_RUNS_PER_AUTOMATION)
        .execute(conn)?;
        Ok(())
    })
    .await
}

/// The Automation as it is now, naming each Device.
pub(crate) async fn load(home: &Home, automation_id: Uuid) -> Result<Option<Automation>> {
    let Some(row) = interact(&home.db, move |conn| store::find(conn, automation_id)).await? else {
        return Ok(None);
    };
    let names = store::device_names(home).await;
    store::to_automation(row, &names).map(Some)
}

/// Records a skipped run, final at once, and pushes it.
pub(crate) async fn skip(
    home: &Home,
    automation_id: Uuid,
    started_by: RunStartedBy,
    due_at: DateTime<Utc>,
    chain_depth: u8,
    reason: SkipReason,
) -> Result<AutomationRun> {
    let run = AutomationRun {
        id: Uuid::new_v4(),
        automation_id,
        started_by,
        chain_depth,
        due_at,
        ran_at: None,
        result: RunResult::Skipped,
        skip_reason: Some(reason),
        outcome: None,
        actions: Vec::new(),
        finished_at: Some(due_at),
    };
    insert(&home.db, &run).await?;
    announce(home, &run);
    Ok(run)
}

/// Sends every action at once and records the run. Returns once each
/// Command has its first outcome; a task follows the rest and finishes the
/// run when the last one is final.
pub(crate) async fn run(
    home: &Home,
    automation: &Automation,
    started_by: RunStartedBy,
    due_at: DateTime<Utc>,
    ran_at: DateTime<Utc>,
    chain_depth: u8,
    result: RunResult,
) -> Result<AutomationRun> {
    let run_id = Uuid::new_v4();
    let mut run = AutomationRun {
        id: run_id,
        automation_id: automation.id,
        started_by,
        chain_depth,
        due_at,
        ran_at: Some(ran_at),
        result,
        skip_reason: None,
        outcome: Some(RunOutcome::Pending),
        actions: automation
            .actions
            .iter()
            .enumerate()
            .map(|(position, action)| RunAction {
                position,
                device_id: action.device_id,
                device_name: action.device_name.clone().unwrap_or_default(),
                command_id: command_id(automation.id, run_id, position),
                outcome: CommandOutcome::PendingDispatch.as_str().to_string(),
                error_code: None,
            })
            .collect(),
        finished_at: None,
    };
    insert(&home.db, &run).await?;

    // Subscribed before sending, so no final outcome is missed.
    let outcomes = home.command_outcomes.subscribe();
    let mut sends = tokio::task::JoinSet::new();
    for (action, sent) in automation.actions.iter().zip(&run.actions) {
        let home = home.clone();
        let (position, command_id) = (sent.position, sent.command_id.clone());
        // A strip's outlet is set as `{ outlet, state }`.
        let (device_id, payload) = (action.device_id, command_payload(&action.payload));
        sends.spawn(async move {
            let sent = execute_set(&home, &command_id, device_id, payload, chain_depth).await;
            (position, sent)
        });
    }
    while let Some(sent) = sends.join_next().await {
        let (position, sent) = sent.map_err(|error| Error::internal(error.to_string()))?;
        let (outcome, error_code) = match sent {
            Ok(outcome) => (outcome, None),
            Err(error) => refused(&error),
        };
        run.actions[position].settle(outcome, error_code);
    }

    settle(home, &mut run).await?;
    if run.outcome == Some(RunOutcome::Pending) {
        tokio::spawn(follow(home.clone(), run.clone(), outcomes));
    }
    Ok(run)
}

/// The final outcome a Command the executor refused ends with.
fn refused(error: &CommandError) -> (CommandOutcome, Option<String>) {
    let outcome = match error {
        CommandError::DeviceNotFound | CommandError::Unavailable => CommandOutcome::Rejected,
        CommandError::Unconfirmed => CommandOutcome::Unconfirmed,
        CommandError::Failed(_)
        | CommandError::Mqtt(_)
        | CommandError::InvalidId
        | CommandError::Store(_)
        | CommandError::Maintenance => CommandOutcome::Failed,
    };
    (outcome, Some(error.code().to_string()))
}

/// Saves the run's actions, finishing and pushing it when every action is
/// final.
async fn settle(home: &Home, run: &mut AutomationRun) -> Result<()> {
    let finished = run.all_final();
    if finished {
        run.finish(home.automations.now());
    }
    let row = RunRow::of(run)?;
    let updated = interact(&home.db, move |conn| {
        diesel::update(runs::table.find(row.id))
            .set((
                runs::actions.eq(row.actions),
                runs::outcome.eq(row.outcome),
                runs::finished_at.eq(row.finished_at),
            ))
            .execute(conn)
    })
    .await?;
    // A deleted Automation took its runs with it: nothing to push.
    if finished && updated > 0 {
        announce(home, run);
    }
    Ok(())
}

/// Follows the run's Commands until each is final.
async fn follow(
    home: Home,
    mut run: AutomationRun,
    mut outcomes: broadcast::Receiver<FinalCommandOutcome>,
) {
    loop {
        let changed = match outcomes.recv().await {
            Ok(outcome) => apply(&mut run, &outcome),
            // Missed some: read the ledger instead.
            Err(RecvError::Lagged(_)) => match from_ledger(&home.db, &mut run).await {
                Ok(changed) => changed,
                Err(error) => {
                    warn!(?error, run_id = %run.id, "could not read the run's Command outcomes");
                    false
                }
            },
            Err(RecvError::Closed) => return,
        };
        if !changed {
            continue;
        }
        if let Err(error) = settle(&home, &mut run).await {
            warn!(?error, run_id = %run.id, "could not record an Automation run");
        }
        if run.outcome != Some(RunOutcome::Pending) {
            // A late failure the ledger recorded before this run was saved
            // as finished may have been passed over by `fail_late`.
            if let Err(error) = refail_from_ledger(&home, &mut run).await {
                warn!(?error, run_id = %run.id, "could not re-read the run's Command outcomes");
            }
            return;
        }
    }
}

/// Applies a final Command outcome to the action that sent it, if any. A
/// Command the adapter fails after it was confirmed (story 45) turns its
/// confirmed action into a failed one.
fn apply(run: &mut AutomationRun, outcome: &FinalCommandOutcome) -> bool {
    let Some(action) = run.actions.iter_mut().find(|action| {
        action.command_id == outcome.command_id
            && (!action.is_final() || fails_confirmed(action, outcome.outcome))
    }) else {
        return false;
    };
    action.settle(outcome.outcome, outcome.error_code.clone());
    true
}

/// Whether `outcome` is a late adapter failure of an action that was
/// confirmed.
fn fails_confirmed(action: &RunAction, outcome: CommandOutcome) -> bool {
    outcome == CommandOutcome::Failed && action.outcome == CommandOutcome::Confirmed.as_str()
}

/// Fails each confirmed action of a finished run whose ledger row has since
/// failed, saving and pushing the run again when one did.
async fn refail_from_ledger(home: &Home, run: &mut AutomationRun) -> Result<()> {
    let mut changed = false;
    for action in &mut run.actions {
        if action.outcome != CommandOutcome::Confirmed.as_str() {
            continue;
        }
        let row = ledger::get(&home.db, &action.command_id)
            .await
            .map_err(Error::internal)?;
        if let Some(row) = row
            && row.outcome_kind() == Some(CommandOutcome::Failed)
        {
            action.settle(CommandOutcome::Failed, row.error_code.clone());
            changed = true;
        }
    }
    if changed {
        settle(home, run).await?;
    }
    Ok(())
}

/// Follows late adapter failures (story 45) for as long as the engine
/// runs: one that fails a Command of a finished run fails that run's
/// confirmed action, so the run's result and the attention it draws follow.
/// A run still pending is left to its own follower.
pub(crate) fn follow_late_failures(home: Home) {
    let mut outcomes = home.command_outcomes.subscribe();
    tokio::spawn(async move {
        loop {
            let outcome = match outcomes.recv().await {
                Ok(outcome) => outcome,
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => return,
            };
            if outcome.outcome != CommandOutcome::Failed {
                continue;
            }
            if let Err(error) = fail_late(&home, &outcome).await {
                warn!(?error, command_id = %outcome.command_id, "could not record a late Command failure");
            }
        }
    });
}

async fn fail_late(home: &Home, outcome: &FinalCommandOutcome) -> Result<()> {
    let Some(run_id) = run_of(&outcome.command_id) else {
        return Ok(());
    };
    let row = interact(&home.db, move |conn| {
        runs::table
            .find(run_id)
            .filter(runs::outcome.ne("pending"))
            .select(RunRow::as_select())
            .first::<RunRow>(conn)
            .optional()
    })
    .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let mut run = row.into_run()?;
    if apply(&mut run, outcome) {
        settle(home, &mut run).await?;
    }
    Ok(())
}

/// The run an Automation's Command id names (see [`command_id`]).
fn run_of(command_id: &str) -> Option<Uuid> {
    let mut parts = command_id.strip_prefix("automation:")?.split(':');
    let _automation = parts.next()?;
    parts.next()?.parse().ok()
}

/// Brings each unfinished action up to its ledger row. An action whose
/// Command never reached the ledger was cut off by a restart: it failed.
async fn from_ledger(db: &DbPool, run: &mut AutomationRun) -> Result<bool> {
    let mut changed = false;
    for action in run.actions.iter_mut().filter(|action| !action.is_final()) {
        let row = ledger::get(db, &action.command_id)
            .await
            .map_err(Error::internal)?;
        match row {
            Some(row) => {
                let Some(outcome) = row.outcome_kind() else {
                    continue;
                };
                if outcome.as_str() != action.outcome {
                    action.settle(outcome, row.error_code.clone());
                    changed = true;
                }
            }
            None => {
                action.settle(CommandOutcome::Failed, Some("interrupted".to_string()));
                changed = true;
            }
        }
    }
    Ok(changed)
}

/// Picks up runs a restart left `pending`: each finishes from the ledger,
/// or is followed until it does.
pub(crate) async fn resume_unfinished(home: &Home) -> Result<()> {
    let pending = interact(&home.db, |conn| {
        runs::table
            .filter(runs::outcome.eq("pending"))
            .select(RunRow::as_select())
            .load::<RunRow>(conn)
    })
    .await?;
    for row in pending {
        let mut run = row.into_run()?;
        let outcomes = home.command_outcomes.subscribe();
        from_ledger(&home.db, &mut run).await?;
        settle(home, &mut run).await?;
        if run.outcome == Some(RunOutcome::Pending) {
            tokio::spawn(follow(home.clone(), run, outcomes));
        }
    }
    Ok(())
}

async fn insert(db: &DbPool, run: &AutomationRun) -> Result<()> {
    let row = RunRow::of(run)?;
    interact(db, move |conn| {
        diesel::insert_into(runs::table)
            .values(&row)
            .execute(conn)?;
        Ok(())
    })
    .await
}

fn announce(home: &Home, run: &AutomationRun) {
    home.emit(DeviceEvent::AutomationRunFinished {
        automation_id: run.automation_id,
        run_id: run.id,
    });
}

/// The camelCase name a unit enum variant has on the wire.
fn wire_name<T: Serialize>(value: &T) -> Result<String> {
    match to_json(value)? {
        JsonValue::String(name) => Ok(name),
        other => Err(Error::internal(format!("{other} is not a wire name"))),
    }
}

fn to_json<T: Serialize>(value: &T) -> Result<JsonValue> {
    serde_json::to_value(value).map_err(|error| Error::internal(error.to_string()))
}

fn from_json<T: serde::de::DeserializeOwned>(value: JsonValue) -> Result<T> {
    serde_json::from_value(value).map_err(|error| {
        Error::internal(format!(
            "a stored Automation run does not read back: {error}"
        ))
    })
}
