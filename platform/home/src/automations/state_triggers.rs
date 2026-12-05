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
    /// The last value of each Capability field: that stream carries no
    /// previous value of its own.
    readings: HashMap<(Uuid, String), JsonValue>,
    /// Hold timers running, by Automation and trigger.
    holds: HashMap<(Uuid, Uuid), Hold>,
}

#[derive(Debug, Clone)]
struct Hold {
    due_at: DateTime<Utc>,
    chain_depth: u8,
    device_id: Uuid,
    field: String,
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
struct Watching {
    automation_id: Uuid,
    trigger_id: Uuid,
    state_match: StateMatch,
    hold_minutes: Option<i64>,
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
        let watching = match watching(home, observed.device_id, &observed.field).await {
            Ok(watching) => watching,
            Err(error) => {
                warn!(?error, "could not read the State triggers");
                return;
            }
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
        for (key, hold) in due {
            self.holds.remove(&key);
            // The trigger may have been edited away while it held.
            let still_watching =
                watching(home, hold.device_id, &hold.field)
                    .await
                    .is_ok_and(|watching| {
                        watching
                            .iter()
                            .any(|trigger| (trigger.automation_id, trigger.trigger_id) == key)
                    });
            if still_watching {
                run(home, key, hold.due_at, hold.chain_depth).await;
            }
        }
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

/// The State triggers of enabled Automations that watch `field` of the
/// Device `device_id`.
async fn watching(
    home: &Home,
    device_id: Uuid,
    field: &str,
) -> crate::error::Result<Vec<Watching>> {
    let pattern = json!([{ "kind": "state", "deviceId": device_id, "field": field }]);
    let rows: Vec<(Uuid, JsonValue)> = interact(&home.db, move |conn| {
        automations::table
            .filter(automations::enabled.eq(true))
            .filter(automations::triggers.contains(pattern))
            .select((automations::id, automations::triggers))
            .load(conn)
    })
    .await?;
    let field = field.to_owned();
    Ok(rows
        .into_iter()
        .flat_map(|(automation_id, triggers)| {
            let triggers: Vec<Trigger> = serde_json::from_value(triggers).unwrap_or_default();
            let field = field.clone();
            triggers
                .into_iter()
                .filter_map(move |trigger| match trigger {
                    Trigger::State {
                        id: Some(trigger_id),
                        device_id: watched,
                        field: watched_field,
                        state_match,
                        hold_minutes,
                        ..
                    } if watched == device_id && watched_field == field => Some(Watching {
                        automation_id,
                        trigger_id,
                        state_match,
                        hold_minutes,
                    }),
                    _ => None,
                })
        })
        .collect())
}
