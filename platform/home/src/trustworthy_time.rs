//! Trustworthy time (ADR-0048): whether Core can trust the Controller clock.
//!
//! Core runs in a container and can't see the host's NTP status, so it asks
//! the Updater. The clock is trustworthy only while the Updater answers that
//! the host's NTP has synchronized it. An Updater that can't be reached,
//! predates the request, or doesn't know, leaves the clock untrustworthy.

use std::time::Duration;

use tokio::sync::watch;

use crate::Home;
use crate::updater_control::{ClockSync, UpdaterControl};

/// How often Core asks the Updater.
const POLL_EVERY: Duration = Duration::from_secs(15);

/// The Trustworthy time flag. It starts untrustworthy until the Updater
/// first says otherwise.
#[derive(Debug)]
pub struct TrustworthyTime {
    flag: watch::Sender<bool>,
}

impl Default for TrustworthyTime {
    fn default() -> Self {
        Self {
            flag: watch::Sender::new(false),
        }
    }
}

impl TrustworthyTime {
    pub fn is_trustworthy(&self) -> bool {
        *self.flag.borrow()
    }

    /// Sees each change of the flag; an unchanged answer is not one.
    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.flag.subscribe()
    }

    /// Asks the Updater once and keeps its answer. Returns the flag.
    pub fn check(&self, updater: &dyn UpdaterControl) -> bool {
        let trustworthy = updater.clock_sync() == ClockSync::Synchronized;
        self.flag.send_if_modified(|held| {
            let changed = *held != trustworthy;
            *held = trustworthy;
            changed
        });
        trustworthy
    }
}

/// Asks the Updater every [`POLL_EVERY`], starting now.
pub fn spawn(home: Home) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(POLL_EVERY);
        loop {
            interval.tick().await;
            home.trustworthy_time.check(home.updater.as_ref());
        }
    });
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use crate::updater_control::{
        ClockSync, ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
    };

    /// An Updater whose clock sync answer the test sets.
    struct ClockUpdater(Mutex<ClockSync>);

    impl UpdaterControl for ClockUpdater {
        fn status(&self) -> Result<ReleaseStatus, String> {
            Err("unused".into())
        }
        fn install(&self, _: Option<&str>) -> Result<(), String> {
            Err("unused".into())
        }
        fn rollback(&self) -> Result<(), String> {
            Err("unused".into())
        }
        fn switch_channel(&self, _: &str) -> Result<SwitchChannelOutcome, String> {
            Err("unused".into())
        }
        fn maintenance_mode(&self) -> bool {
            false
        }
        fn open_link(&self, _: &str, _: &str) -> Result<UpdaterLinkAnswer, String> {
            Err("unused".into())
        }
        fn clock_sync(&self) -> ClockSync {
            *self.0.lock().unwrap()
        }
    }

    /// Core keeps asking, so the flag follows the Updater without anyone
    /// calling `check`. Tokio's paused clock moves time; nothing sleeps.
    #[tokio::test(start_paused = true)]
    async fn core_polls_the_updater_and_subscribers_see_each_change() {
        let updater = Arc::new(ClockUpdater(Mutex::new(ClockSync::Synchronized)));
        let mut home = crate::test_support::home(nemu_db::unreachable_pool(), "controller");
        home.updater = updater.clone();
        let mut subscriber = home.trustworthy_time.subscribe();
        super::spawn(home.clone());

        subscriber.changed().await.unwrap();
        assert!(*subscriber.borrow_and_update());

        *updater.0.lock().unwrap() = ClockSync::NotSynchronized;
        tokio::time::advance(super::POLL_EVERY).await;
        subscriber.changed().await.unwrap();
        assert!(!*subscriber.borrow_and_update());
        assert!(!home.trustworthy_time.is_trustworthy());
    }
}
