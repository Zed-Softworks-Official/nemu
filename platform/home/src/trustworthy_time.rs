
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use tokio::sync::watch;

use crate::Home;
use crate::updater_control::{ClockSync, UpdaterControl};

const POLL_EVERY: Duration = Duration::from_secs(15);

#[derive(Debug)]
pub struct TrustworthyTime {
    flag: watch::Sender<bool>,
    since: Mutex<Option<DateTime<Utc>>>,
}

impl Default for TrustworthyTime {
    fn default() -> Self {
        Self {
            flag: watch::Sender::new(false),
            since: Mutex::new(None),
        }
    }
}

impl TrustworthyTime {
    pub fn is_trustworthy(&self) -> bool {
        *self.flag.borrow()
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.flag.subscribe()
    }

    pub fn untrustworthy_since(&self) -> Option<DateTime<Utc>> {
        *self
            .since
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn check(&self, updater: &dyn UpdaterControl) -> bool {
        self.check_at(updater, Utc::now())
    }

    pub fn check_at(&self, updater: &dyn UpdaterControl, now: DateTime<Utc>) -> bool {
        let trustworthy = updater.clock_sync() == ClockSync::Synchronized;
        self.flag.send_if_modified(|held| {
            let changed = *held != trustworthy;
            if changed {
                *self
                    .since
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                    (!trustworthy).then_some(now);
            }
            *held = trustworthy;
            changed
        });
        trustworthy
    }
}

pub fn spawn(home: Home) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(POLL_EVERY);
        loop {
            interval.tick().await;
            let now = home.automations.now();
            let updater = Arc::clone(&home.updater);
            let trustworthy_time = Arc::clone(&home.trustworthy_time);
            let _ = tokio::task::spawn_blocking(move || {
                trustworthy_time.check_at(updater.as_ref(), now);
            })
            .await;
        }
    });
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use crate::updater_control::{
        ClockSync, ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
    };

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

    #[test]
    fn remembers_when_the_clock_stopped_being_trustworthy() {
        let at = |instant: &str| instant.parse::<chrono::DateTime<chrono::Utc>>().unwrap();
        let time = super::TrustworthyTime::default();
        let synced = ClockUpdater(Mutex::new(ClockSync::Synchronized));
        let unsynced = ClockUpdater(Mutex::new(ClockSync::NotSynchronized));
        assert_eq!(time.untrustworthy_since(), None);

        time.check_at(&unsynced, at("2026-06-01T10:00:00Z"));
        assert_eq!(
            time.untrustworthy_since(),
            None,
            "untrustworthy since start"
        );

        time.check_at(&synced, at("2026-06-01T10:01:00Z"));
        assert_eq!(time.untrustworthy_since(), None);

        time.check_at(&unsynced, at("2026-06-01T10:02:00Z"));
        time.check_at(&unsynced, at("2026-06-01T10:03:00Z"));
        assert_eq!(
            time.untrustworthy_since(),
            Some(at("2026-06-01T10:02:00Z")),
            "a repeated answer keeps the first time"
        );

        time.check_at(&synced, at("2026-06-01T10:04:00Z"));
        assert_eq!(time.untrustworthy_since(), None);
    }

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
