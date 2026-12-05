//! Time triggers (`time`, `oneOff`, `sun`): the Time-trigger ticket
//! (NEM-418) fills this source in. It fires due triggers through
//! [`super::engine::fire`] and records missed ones with
//! [`super::engine::skip`].

use std::sync::Arc;

use chrono::{DateTime, Utc};

use super::engine::{SourceFuture, TriggerSource};
use crate::state::Home;

#[derive(Debug, Default)]
pub(super) struct TimeTriggers {}

impl TriggerSource for TimeTriggers {
    fn start(self: Arc<Self>, _home: Home) -> SourceFuture<'static> {
        Box::pin(async {})
    }

    fn tick<'a>(&'a self, _home: &'a Home, _now: DateTime<Utc>) -> SourceFuture<'a> {
        Box::pin(async {})
    }
}
