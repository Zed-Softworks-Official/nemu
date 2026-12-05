//! The Automation engine (NEM-417): what runs an Automation, on Core's own.
//!
//! The engine reads time only from its injected [`Clock`], so tests move
//! time instead of sleeping. Each kind of trigger is a [`TriggerSource`]:
//! it watches for its own events, and on each [`AutomationEngine::tick`]
//! handles what is due. A source starts a run with [`fire`], which checks
//! needs attention and the Automation conditions, then sends the actions;
//! Run now ([`super::runs::run_now_for_client`]) skips the conditions.

use std::collections::{HashMap, VecDeque};
use std::fmt::Debug;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, SubsecRound, Utc};
use tracing::warn;
use uuid::Uuid;

use super::conditions::{self, ConditionCheck};
use super::model::TriggerKind;
use super::runs::{self, AutomationRun, RunResult, RunStartedBy, SkipReason};
use super::{state_triggers, time_triggers};
use crate::error::Result;
use crate::state::Home;

/// How often the running engine ticks.
const TICK_EVERY: Duration = Duration::from_secs(1);

/// The deepest chain of Automation runs that still runs (ADR-0047).
pub const MAX_CHAIN_DEPTH: u8 = 5;
/// The most runs one Automation makes in [`RATE_WINDOW`] (ADR-0047).
pub const MAX_RUNS_PER_MINUTE: usize = 10;
const RATE_WINDOW: chrono::TimeDelta = chrono::TimeDelta::minutes(1);

/// Where the engine reads the time.
pub trait Clock: Send + Sync + Debug {
    fn now(&self) -> DateTime<Utc>;
}

/// The Controller clock.
#[derive(Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

/// A clock a test sets and moves.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug)]
pub struct ManualClock(std::sync::Mutex<DateTime<Utc>>);

#[cfg(any(test, feature = "test-support"))]
impl ManualClock {
    pub fn new(at: DateTime<Utc>) -> Self {
        Self(std::sync::Mutex::new(at))
    }

    pub fn set(&self, at: DateTime<Utc>) {
        *self.0.lock().unwrap() = at;
    }

    pub fn advance(&self, by: chrono::Duration) {
        *self.0.lock().unwrap() += by;
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Clock for ManualClock {
    fn now(&self) -> DateTime<Utc> {
        *self.0.lock().unwrap()
    }
}

pub type SourceFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

/// One kind of trigger. The engine holds one of each for the life of the
/// Core process (one State epoch), so a source keeps what it remembers in
/// memory in itself, and a restart starts it over.
pub trait TriggerSource: Send + Sync {
    /// Called once when the engine starts, before the first tick and after
    /// unfinished runs are picked up again. A source subscribes to what it
    /// watches here, before it catches up on anything it missed, and may
    /// spawn its own task.
    fn start(self: Arc<Self>, home: Home) -> SourceFuture<'static>;

    /// Handles whatever is due at `now`: the engine calls it every second,
    /// and tests after moving the clock.
    fn tick<'a>(&'a self, home: &'a Home, now: DateTime<Utc>) -> SourceFuture<'a>;
}

/// The engine: the clock and one source per trigger kind.
pub struct AutomationEngine {
    clock: Arc<dyn Clock>,
    sources: Vec<Arc<dyn TriggerSource>>,
    /// The State trigger source, also in `sources`, kept for tests that
    /// count its database reads.
    #[cfg(any(test, feature = "test-support"))]
    state_triggers: Arc<state_triggers::StateTriggers>,
    /// When each Automation ran in the last [`RATE_WINDOW`], oldest first.
    recent_runs: Mutex<HashMap<Uuid, VecDeque<DateTime<Utc>>>>,
}

impl Debug for AutomationEngine {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AutomationEngine")
            .field("clock", &self.clock)
            .finish_non_exhaustive()
    }
}

impl Default for AutomationEngine {
    fn default() -> Self {
        Self::new(Arc::new(SystemClock))
    }
}

impl AutomationEngine {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        let state_triggers = Arc::new(state_triggers::StateTriggers::default());
        Self {
            clock,
            sources: vec![
                Arc::new(time_triggers::TimeTriggers::default()),
                state_triggers.clone(),
            ],
            #[cfg(any(test, feature = "test-support"))]
            state_triggers,
            recent_runs: Mutex::default(),
        }
    }

    /// Counts a run of the Automation at `now`, unless it already ran
    /// [`MAX_RUNS_PER_MINUTE`] times in the minute before.
    fn admit_run(&self, automation_id: Uuid, now: DateTime<Utc>) -> bool {
        let mut recent = self
            .recent_runs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        recent.retain(|_, runs| {
            while runs.front().is_some_and(|ran| *ran <= now - RATE_WINDOW) {
                runs.pop_front();
            }
            !runs.is_empty()
        });
        let runs = recent.entry(automation_id).or_default();
        if runs.len() >= MAX_RUNS_PER_MINUTE {
            return false;
        }
        runs.push_back(now);
        true
    }

    /// The clock's time, to the microsecond PostgreSQL keeps, so a run
    /// reads back as it was sent.
    pub fn now(&self) -> DateTime<Utc> {
        self.clock.now().trunc_subsecs(6)
    }

    /// How many times the State trigger source read the State triggers
    /// from the database: once, then once after each Automation change.
    #[cfg(any(test, feature = "test-support"))]
    pub async fn state_trigger_loads(&self) -> usize {
        self.state_triggers.loads().await
    }

    /// One pass of every trigger source at the clock's time.
    pub async fn tick(&self, home: &Home) {
        let now = self.now();
        for source in &self.sources {
            source.tick(home, now).await;
        }
    }
}

/// Starts the engine with Core: picks up runs a restart interrupted, starts
/// each trigger source, then ticks every second.
pub fn spawn(home: Home) {
    tokio::spawn(async move {
        start(&home).await;
        let mut interval = tokio::time::interval(TICK_EVERY);
        loop {
            interval.tick().await;
            home.automations.tick(&home).await;
        }
    });
}

/// Picks up runs a restart interrupted and starts each trigger source,
/// without ticking: [`spawn`] does this first, and tests call it to start
/// the engine on a clock they move.
pub async fn start(home: &Home) {
    runs::follow_late_failures(home.clone());
    if let Err(error) = runs::resume_unfinished(home).await {
        warn!(?error, "could not pick up unfinished Automation runs");
    }
    for source in &home.automations.sources {
        Arc::clone(source).start(home.clone()).await;
    }
}

/// Whether a trigger's run is on time or within the grace window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timing {
    OnTime,
    Late,
}

/// A trigger that fired: what a [`TriggerSource`] hands [`fire`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Firing {
    pub automation_id: Uuid,
    pub trigger_id: Uuid,
    pub trigger_kind: TriggerKind,
    /// The trigger's due time, or when its hold ended.
    pub due_at: DateTime<Utc>,
    pub timing: Timing,
    /// How many Automation runs led here (ADR-0047): 0 for a Time trigger,
    /// the state change's depth + 1 for a State trigger.
    pub chain_depth: u8,
}

/// Runs the Automation for a trigger that fired. A disabled or deleted
/// Automation does nothing (`None`). A firing past [`MAX_CHAIN_DEPTH`], an
/// Automation that needs attention or whose conditions don't hold, and one
/// that already ran [`MAX_RUNS_PER_MINUTE`] times in the last minute record
/// a skipped run. Otherwise its actions are sent and the run is recorded.
pub async fn fire(home: &Home, firing: Firing) -> Result<Option<AutomationRun>> {
    let Some(automation) = runs::load(home, firing.automation_id).await? else {
        return Ok(None);
    };
    if !automation.enabled {
        return Ok(None);
    }
    let started_by = RunStartedBy::Trigger {
        trigger_id: firing.trigger_id,
        trigger_kind: firing.trigger_kind,
    };
    let skip = |reason| {
        runs::skip(
            home,
            firing.automation_id,
            started_by.clone(),
            firing.due_at,
            firing.chain_depth,
            reason,
        )
    };
    if firing.chain_depth > MAX_CHAIN_DEPTH {
        return skip(SkipReason::ChainDepthCap).await.map(Some);
    }
    if let Some(reason) = &automation.needs_attention {
        return skip(SkipReason::from(reason)).await.map(Some);
    }
    let now = home.automations.now();
    match conditions::evaluate(home, &automation, now).await {
        ConditionCheck::Met => {}
        ConditionCheck::NotMet => return skip(SkipReason::ConditionNotMet).await.map(Some),
        ConditionCheck::Unavailable => {
            return skip(SkipReason::ConditionUnavailable).await.map(Some);
        }
    }
    if !home.automations.admit_run(automation.id, now) {
        return skip(SkipReason::RateCap).await.map(Some);
    }
    let result = match firing.timing {
        Timing::OnTime => RunResult::OnTime,
        Timing::Late => RunResult::Late,
    };
    runs::run(
        home,
        &automation,
        started_by,
        firing.due_at,
        now,
        firing.chain_depth,
        result,
    )
    .await
    .map(Some)
}

/// Records a run skipped for `reason` without looking at the Automation,
/// such as a Time trigger missed by more than the grace window.
pub async fn skip(
    home: &Home,
    automation_id: Uuid,
    started_by: RunStartedBy,
    due_at: DateTime<Utc>,
    chain_depth: u8,
    reason: SkipReason,
) -> Result<AutomationRun> {
    runs::skip(home, automation_id, started_by, due_at, chain_depth, reason).await
}
