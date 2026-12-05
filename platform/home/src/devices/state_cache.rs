use dashmap::DashMap;
use dashmap::mapref::entry::Entry;
use serde_json::Value as JsonValue;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::capabilities::StateEpoch;

const CHANGE_BUFFER: usize = 512;

/// One state field of a Device taking a new value. The engine that reacts to
/// Device state reads these instead of whole state reports.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceStateChange {
    pub device_id: Uuid,
    /// The top-level key of the Device's reported state, such as `state`,
    /// `brightness` or `contact`.
    pub field: String,
    /// `None` when this State epoch has no earlier value for the field.
    pub previous: Option<JsonValue>,
    pub current: JsonValue,
    pub epoch: StateEpoch,
    /// The chain depth of the Command this report confirmed (ADR-0047); 0
    /// when it confirmed none.
    pub chain_depth: u8,
}

/// The last state each Device reported in this Core process. Each process
/// is its own State epoch, so after a restart no field has a previous value.
#[derive(Debug)]
pub struct StateCache {
    states: DashMap<Uuid, JsonValue>,
    online: DashMap<Uuid, bool>,
    epoch: StateEpoch,
    changes: broadcast::Sender<DeviceStateChange>,
}

impl Default for StateCache {
    fn default() -> Self {
        Self {
            states: DashMap::new(),
            online: DashMap::new(),
            epoch: StateEpoch::new(),
            changes: broadcast::channel(CHANGE_BUFFER).0,
        }
    }
}

impl StateCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Device state changes from now on.
    pub fn subscribe(&self) -> broadcast::Receiver<DeviceStateChange> {
        self.changes.subscribe()
    }

    /// Replaces the Device's state and publishes a change for each top-level
    /// field whose value differs from the one it replaces. A field the report
    /// leaves out keeps no change.
    pub(crate) fn record(&self, device_id: Uuid, state: JsonValue, chain_depth: u8) {
        let previous = match self.states.entry(device_id) {
            Entry::Occupied(mut entry) => Some(entry.insert(state.clone())),
            Entry::Vacant(entry) => {
                entry.insert(state.clone());
                None
            }
        };
        let Some(fields) = state.as_object() else {
            return;
        };
        let earlier = previous.as_ref().and_then(JsonValue::as_object);
        for (field, current) in fields {
            let before = earlier.and_then(|earlier| earlier.get(field));
            if before == Some(current) {
                continue;
            }
            let _ = self.changes.send(DeviceStateChange {
                device_id,
                field: field.clone(),
                previous: before.cloned(),
                current: current.clone(),
                epoch: self.epoch,
                chain_depth,
            });
        }
    }

    pub fn get_state(&self, device_id: Uuid) -> Option<JsonValue> {
        self.states.get(&device_id).map(|v| v.clone())
    }

    pub fn set_online(&self, device_id: Uuid, online: bool) {
        self.online.insert(device_id, online);
    }

    pub(crate) fn set_online_if_unknown(&self, device_id: Uuid, online: bool) {
        self.online.entry(device_id).or_insert(online);
    }

    pub(crate) fn online_status(&self, device_id: Uuid) -> Option<bool> {
        self.online.get(&device_id).map(|v| *v)
    }

    pub(crate) fn remove(&self, device_id: Uuid) {
        self.states.remove(&device_id);
        self.online.remove(&device_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_online_if_unknown_does_not_override() {
        let cache = StateCache::new();
        let id = Uuid::nil();
        cache.set_online(id, false);
        cache.set_online_if_unknown(id, true);
        assert_eq!(cache.online_status(id), Some(false));
        assert!(!cache.online_status(id).unwrap_or(false));

        let other = Uuid::new_v4();
        cache.set_online_if_unknown(other, true);
        assert_eq!(cache.online_status(other), Some(true));
        assert!(cache.online_status(other).unwrap_or(false));
    }
}
