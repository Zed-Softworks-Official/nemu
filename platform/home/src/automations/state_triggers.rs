//! State triggers (NEM-419): an Automation runs when a Device state field
//! changes into a matching value, or crosses a threshold.
//!
//! The source watches two streams: Device state changes from the state
//! cache, and canonical numeric Capabilities (power, energy, voltage,
//! current), which reach only the Capability service. A trigger fires only
//! on a transition into its match, which needs a known previous value in
//! this State epoch: everything here lives in memory, so a restart starts
//! with no previous values and no running hold timers.
//!
//! Changes wake a task that handles them at once; [`StateTriggers::tick`]
//! handles any still waiting, then the hold timers that are due.
//!
//! The State triggers themselves are read from the database once into an
//! index by Device and field, and read again only after an Automation
//! changes (`automationChanged`), so a reading costs no query.

use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use diesel::PgJsonbExpressionMethods;
use diesel::prelude::*;
use serde_json::{Value as JsonValue, json};
use tokio::sync::Mutex;
use tokio::sync::broadcast::{self, error::RecvError, error::TryRecvError};
use tracing::warn;
use uuid::Uuid;

use super::conditions::matches;
use super::engine::{Firing, SourceFuture, Timing, TriggerSource, fire};
use super::model::{StateMatch, Trigger, TriggerKind};
use super::store::interact;
use crate::capabilities::CapabilityChange;
use crate::db::schema::automations;
use crate::devices::{DeviceStateChange, state_fields};
use crate::events::DeviceEvent;
use crate::state::Home;

#[derive(Default)]
pub(super) struct StateTriggers {
    epoch: Mutex<Epoch>,
}

/// What this State epoch has seen.
#[derive(Default)]
struct Epoch {
    devices: Option<broadcast::Receiver<DeviceStateChange>>,
    capabilities: Option<broadcast::Receiver<CapabilityChange>>,
    /// Home events, for the Automation changes that make `index` stale.
    events: Option<broadcast::Receiver<DeviceEvent>>,
    /// The State triggers of enabled Automations by the Device and field
    /// they watch, or `None` until read again.
    index: Option<Index>,
    /// The last value of each Capability field: that stream carries no
    /// previous value of its own.
    readings: HashMap<(Uuid, String), JsonValue>,
    /// Hold timers running, by Automation and trigger.
    holds: HashMap<(Uuid, Uuid), Hold>,
    /// How many times the State triggers were read from the database.
    loads: usize,
}

type Index = HashMap<(Uuid, String), Vec<Watching>>;

#[derive(Debug, Clone)]
struct Hold {
    due_at: DateTime<Utc>,
    chain_depth: u8,
    device_id: Uuid,
    field: String,
    /// The trigger as it was when the hold started: an edit since ends it.
    state_match: StateMatch,
    hold_minutes: i64,
}

/// A Device state field taking a new value. `None` is no value: the field
/// is unavailable.
struct Observed {
    device_id: Uuid,
    field: String,
    previous: Option<JsonValue>,
    current: Option<JsonValue>,
    chain_depth: u8,
}

/// One State trigger that watches the observed field.
#[derive(Clone)]
struct Watching {
    automation_id: Uuid,
    trigger_id: Uuid,
    state_match: StateMatch,
    hold_minutes: Option<i64>,
}

impl StateTriggers {
    #[cfg(any(test, feature = "test-support"))]
    pub(super) async fn loads(&self) -> usize {
        self.epoch.lock().await.loads
    }
}

impl TriggerSource for StateTriggers {
    fn start(self: Arc<Self>, home: Home) -> SourceFuture<'static> {
        Box::pin(async move {
            let mut device_wake = home.state_cache.subscribe();
            let mut capability_wake = home.capabilities.subscribe();
            {
                let mut epoch = self.epoch.lock().await;
                epoch.devices = Some(home.state_cache.subscribe());
                epoch.capabilities = Some(home.capabilities.subscribe());
                epoch.events = Some(home.events.subscribe());
            }
            tokio::spawn(async move {
                loop {
                    let woke = tokio::select! {
                        woke = device_wake.recv() => !matches!(woke, Err(RecvError::Closed)),
                        woke = capability_wake.recv() => !matches!(woke, Err(RecvError::Closed)),
                    };
                    if !woke {
                        return;
                    }
                    self.epoch.lock().await.handle_waiting(&home).await;
                }
            });
        })
    }

    fn tick<'a>(&'a self, home: &'a Home, now: DateTime<Utc>) -> SourceFuture<'a> {
        Box::pin(async move {
            let mut epoch = self.epoch.lock().await;
            epoch.handle_waiting(home).await;
            epoch.end_holds(home, now).await;
        })
    }
}

impl Epoch {
    /// Handles every change waiting on either stream.
    async fn handle_waiting(&mut self, home: &Home) {
        self.forget_changed_automations();
        while let Some(change) = next(&mut self.devices) {
            self.observe(
                home,
                Observed {
                    device_id: change.device_id,
                    field: change.field,
                    previous: change.previous,
                    current: Some(change.current),
                    chain_depth: change.chain_depth,
                },
            )
            .await;
        }
        while let Some(change) = next(&mut self.capabilities) {
            if let Some(observed) = self.reading(home, &change).await {
                self.observe(home, observed).await;
            }
        }
    }

    /// A Capability change as a change of its Device state field, or `None`
    /// when the field's value is what it was.
    async fn reading(&mut self, home: &Home, change: &CapabilityChange) -> Option<Observed> {
        let state = &change.state;
        let protocol = crate::devices::Protocol::parse(&state.device.protocol)?;
        let device = home
            .registry
            .get_by_external(protocol, &state.device.external_id)
            .await?;
        let field = state_fields::capability_field_name(state);
        let current = state_fields::capability_reading(state).map(|reading| json!(reading));
        let key = (device.id, field.clone());
        let previous = match &current {
            Some(value) => self.readings.insert(key, value.clone()),
            None => self.readings.remove(&key),
        };
        (previous != current).then_some(Observed {
            device_id: device.id,
            field,
            previous,
            current,
            // A reading is no Command's confirmation.
            chain_depth: 0,
        })
    }

    async fn observe(&mut self, home: &Home, observed: Observed) {
        let Some(watching) = self
            .watching(home, observed.device_id, &observed.field)
            .await
        else {
            return;
        };
        let now = home.automations.now();
        let chain_depth = observed.chain_depth.saturating_add(1);
        for trigger in watching {
            let key = (trigger.automation_id, trigger.trigger_id);
            let is_match = observed
                .current
                .as_ref()
                .is_some_and(|value| matches(&trigger.state_match, value));
            if !is_match {
                self.holds.remove(&key);
                continue;
            }
            // Only a change from a known value that didn't match is a
            // transition into the match.
            let was_match = match &observed.previous {
                Some(previous) => matches(&trigger.state_match, previous),
                None => true,
            };
            if was_match {
                continue;
            }
            match trigger.hold_minutes.filter(|minutes| *minutes > 0) {
                Some(minutes) => {
                    let due_at = now + Duration::minutes(minutes);
                    self.holds.insert(
                        key,
                        Hold {
                            due_at,
                            chain_depth,
                            device_id: observed.device_id,
                            field: observed.field.clone(),
                            state_match: trigger.state_match.clone(),
                            hold_minutes: minutes,
                        },
                    );
                }
                None => run(home, key, now, chain_depth).await,
            }
        }
    }

    /// Runs each Automation whose hold timer is due.
    async fn end_holds(&mut self, home: &Home, now: DateTime<Utc>) {
        let mut due: Vec<_> = self
            .holds
            .iter()
            .filter(|(_, hold)| hold.due_at <= now)
            .map(|(key, hold)| (*key, hold.clone()))
            .collect();
        due.sort_by_key(|(_, hold)| hold.due_at);
        if !due.is_empty() {
            self.forget_changed_automations();
        }
        for (key, hold) in due {
            self.holds.remove(&key);
            // The trigger may have been edited while it held: editors keep
            // its id, so its match and hold length must be unchanged too.
            let still_watching = self
                .watching(home, hold.device_id, &hold.field)
                .await
                .is_some_and(|watching| {
                    watching.iter().any(|trigger| {
                        (trigger.automation_id, trigger.trigger_id) == key
                            && trigger.state_match == hold.state_match
                            && trigger.hold_minutes == Some(hold.hold_minutes)
                    })
                });
            if still_watching {
                run(home, key, hold.due_at, hold.chain_depth).await;
            }
        }
    }

    /// Drops the index once any Automation changed since it was read. Without
    /// the event stream (before `start`), it is never kept.
    fn forget_changed_automations(&mut self) {
        let Some(events) = self.events.as_mut() else {
            self.index = None;
            return;
        };
        loop {
            match events.try_recv() {
                Ok(DeviceEvent::AutomationChanged { .. }) | Err(TryRecvError::Lagged(_)) => {
                    self.index = None;
                }
                Ok(_) => {}
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
            }
        }
    }

    /// The State triggers that watch `field` of the Device `device_id`,
    /// reading them all from the database first when the index is stale.
    /// `None` when they can't be read.
    async fn watching(
        &mut self,
        home: &Home,
        device_id: Uuid,
        field: &str,
    ) -> Option<Vec<Watching>> {
        if self.index.is_none() {
            self.loads += 1;
            match load(home).await {
                Ok(index) => self.index = Some(index),
                Err(error) => {
                    warn!(?error, "could not read the State triggers");
                    return None;
                }
            }
        }
        let index = self.index.as_ref()?;
        Some(
            index
                .get(&(device_id, field.to_owned()))
                .cloned()
                .unwrap_or_default(),
        )
    }
}

/// The next change on `stream`, skipping over any it was too slow to keep.
fn next<T: Clone>(stream: &mut Option<broadcast::Receiver<T>>) -> Option<T> {
    let stream = stream.as_mut()?;
    loop {
        match stream.try_recv() {
            Ok(change) => return Some(change),
            Err(TryRecvError::Lagged(missed)) => {
                warn!(missed, "State triggers missed Device state changes");
            }
            Err(TryRecvError::Empty | TryRecvError::Closed) => return None,
        }
    }
}

async fn run(
    home: &Home,
    (automation_id, trigger_id): (Uuid, Uuid),
    due_at: DateTime<Utc>,
    chain_depth: u8,
) {
    let firing = Firing {
        automation_id,
        trigger_id,
        trigger_kind: TriggerKind::State,
        due_at,
        timing: Timing::OnTime,
        chain_depth,
    };
    if let Err(error) = fire(home, firing).await {
        warn!(?error, %automation_id, "could not run an Automation for its State trigger");
    }
}

/// The State triggers of every enabled Automation, by the Device and field
/// each watches.
async fn load(home: &Home) -> crate::error::Result<Index> {
    let pattern = json!([{ "kind": "state" }]);
    let rows: Vec<(Uuid, JsonValue)> = interact(&home.db, move |conn| {
        automations::table
            .filter(automations::enabled.eq(true))
            .filter(automations::triggers.contains(pattern))
            .select((automations::id, automations::triggers))
            .load(conn)
    })
    .await?;
    let mut index = Index::new();
    for (automation_id, triggers) in rows {
        let triggers: Vec<Trigger> = serde_json::from_value(triggers).unwrap_or_default();
        for trigger in triggers {
            if let Trigger::State {
                id: Some(trigger_id),
                device_id,
                field,
                state_match,
                hold_minutes,
                ..
            } = trigger
            {
                index.entry((device_id, field)).or_default().push(Watching {
                    automation_id,
                    trigger_id,
                    state_match,
                    hold_minutes,
                });
            }
        }
    }
    Ok(index)
}
