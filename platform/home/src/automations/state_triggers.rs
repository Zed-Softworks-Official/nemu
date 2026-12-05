//! State triggers: the State-trigger ticket (NEM-419) fills this source in.
//! It subscribes to `home.state_cache.subscribe()` in `start`, keeps
//! previous values and hold timers for this State epoch, and fires through
//! [`super::engine::fire`].

use std::sync::Arc;

use chrono::{DateTime, Utc};

use super::engine::{SourceFuture, TriggerSource};
use crate::state::Home;

#[derive(Debug, Default)]
pub(super) struct StateTriggers {}

impl TriggerSource for StateTriggers {
    fn start(self: Arc<Self>, _home: Home) -> SourceFuture<'static> {
        Box::pin(async {})
    }

    fn tick<'a>(&'a self, _home: &'a Home, _now: DateTime<Utc>) -> SourceFuture<'a> {
        Box::pin(async {})
    }
}
