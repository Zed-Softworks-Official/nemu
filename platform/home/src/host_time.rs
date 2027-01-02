use std::sync::Once;

use chrono::{DateTime, Utc};
use nemu_system::{BootTime, Host};
use tracing::warn;

/// The host's wall clock, which network time can move, beside the time since
/// the Controller started, which it can't.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostTime {
    pub(crate) wall: DateTime<Utc>,
    pub(crate) boot: Option<BootTime>,
}

impl HostTime {
    pub fn read(host: &dyn Host, wall: DateTime<Utc>) -> Self {
        static UNREADABLE: Once = Once::new();
        let boot = host
            .boot_time()
            .inspect_err(|error| {
                UNREADABLE.call_once(
                    || warn!(%error, "the time since the Controller started could not be read"),
                );
            })
            .ok();
        Self { wall, boot }
    }
}
