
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

const TICK_EVERY: Duration = Duration::from_secs(1);

pub const MAX_CHAIN_DEPTH: u8 = 5;
pub const FIRST_RUN_DEPTH: u8 = 1;
pub const MAX_RUNS_PER_MINUTE: usize = 10;
const RATE_WINDOW: chrono::TimeDelta = chrono::TimeDelta::minutes(1);

pub trait Clock: Send + Sync + Debug {
    fn now(&self) -> DateTime<Utc>;
}

#[derive(Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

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

pub trait TriggerSource: Send + Sync {
    fn start(self: Arc<Self>, home: Home) -> SourceFuture<'static>;

    fn tick<'a>(&'a self, home: &'a Home, now: DateTime<Utc>) -> SourceFuture<'a>;
}

pub struct AutomationEngine {
    clock: Arc<dyn Clock>,
    sources: Vec<Arc<dyn TriggerSource>>,
    #[cfg(any(test, feature = "test-support"))]
    state_triggers: Arc<state_triggers::StateTriggers>,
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

    pub fn now(&self) -> DateTime<Utc> {
        self.clock.now().trunc_subsecs(6)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub async fn state_trigger_loads(&self) -> usize {
        self.state_triggers.loads().await
    }

    pub async fn tick(&self, home: &Home) {
        let now = self.now();
        for source in &self.sources {
            source.tick(home, now).await;
        }
    }
}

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

pub async fn start(home: &Home) {
    runs::follow_late_failures(home.clone());
    if let Err(error) = runs::resume_unfinished(home).await {
        warn!(?error, "could not pick up unfinished Automation runs");
    }
    for source in &home.automations.sources {
        Arc::clone(source).start(home.clone()).await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timing {
    OnTime,
    Late,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Firing {
    pub automation_id: Uuid,
    pub trigger_id: Uuid,
    pub trigger_kind: TriggerKind,
    pub due_at: DateTime<Utc>,
    pub timing: Timing,
    pub chain_depth: u8,
}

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
