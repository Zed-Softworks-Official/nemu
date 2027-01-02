use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::HealthAlert;
use crate::system::Service;

const ALERT_AFTER: Duration = Duration::from_secs(5 * 60);
const RECOVERED_AFTER: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Condition {
    Cpu,
    CpuTemperature,
    Memory,
    Disk,
    Service(Service),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Signal {
    Clear,
    Unsettled,
    Warning,
    Critical,
    BeingRestarted,
    RestarterGaveUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum State {
    Healthy,
    Breaching { since: Duration },
    Alerted,
    Recovering { since: Duration },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Event {
    Alert(HealthAlert),
    Recovered,
}

impl State {
    pub(super) fn is_alerted(self) -> bool {
        matches!(self, Self::Alerted | Self::Recovering { .. })
    }

    pub(super) fn next(self, signal: Signal, now: Duration) -> (Self, Option<Event>) {
        let alert = |kind| (Self::Alerted, Some(Event::Alert(kind)));
        match (self, signal) {
            (Self::Healthy | Self::Breaching { .. }, Signal::RestarterGaveUp) => {
                alert(HealthAlert::RestarterExhausted)
            }
            (Self::Healthy, Signal::Warning | Signal::Critical | Signal::BeingRestarted) => {
                (Self::Breaching { since: now }, None)
            }
            (Self::Breaching { since }, Signal::Warning) if now - since >= ALERT_AFTER => {
                alert(HealthAlert::HealthWarning)
            }
            (Self::Breaching { since }, Signal::Critical) if now - since >= ALERT_AFTER => {
                alert(HealthAlert::HealthCritical)
            }
            (
                Self::Breaching { .. },
                Signal::Warning | Signal::Critical | Signal::BeingRestarted,
            ) => (self, None),
            (Self::Healthy | Self::Breaching { .. }, Signal::Clear | Signal::Unsettled) => {
                (Self::Healthy, None)
            }
            (Self::Alerted, Signal::Clear) => (Self::Recovering { since: now }, None),
            (Self::Recovering { since }, Signal::Clear) if now - since >= RECOVERED_AFTER => {
                (Self::Healthy, Some(Event::Recovered))
            }
            (Self::Recovering { .. }, Signal::Clear) => (self, None),
            (Self::Alerted | Self::Recovering { .. }, _) => (Self::Alerted, None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOK_EVERY: u64 = 15;

    struct Watched {
        state: State,
        now: Duration,
    }

    impl Watched {
        fn new() -> Self {
            Self {
                state: State::Healthy,
                now: Duration::ZERO,
            }
        }

        fn shows(&mut self, signal: Signal, seconds: u64) -> Vec<Event> {
            (0..seconds / LOOK_EVERY)
                .filter_map(|_| {
                    let (state, event) = self.state.next(signal, self.now);
                    self.state = state;
                    self.now += Duration::from_secs(LOOK_EVERY);
                    event
                })
                .collect()
        }
    }

    const MINUTE: u64 = 60;
    const DAY: u64 = 24 * 60 * MINUTE;

    #[test]
    fn a_breach_alerts_once_however_long_it_lasts() {
        for (signal, alert) in [
            (Signal::Warning, HealthAlert::HealthWarning),
            (Signal::Critical, HealthAlert::HealthCritical),
        ] {
            let mut watched = Watched::new();
            assert_eq!(watched.shows(signal, 5 * MINUTE), []);
            assert_eq!(watched.shows(signal, DAY), [Event::Alert(alert)]);
        }
    }

    #[test]
    fn a_spike_shorter_than_five_minutes_sends_nothing() {
        let mut watched = Watched::new();
        for _ in 0..20 {
            assert_eq!(watched.shows(Signal::Critical, 5 * MINUTE), []);
            assert_eq!(watched.shows(Signal::Unsettled, 15), []);
        }
    }

    #[test]
    fn a_warning_that_becomes_critical_keeps_its_time_and_alerts_once() {
        let mut watched = Watched::new();
        assert_eq!(watched.shows(Signal::Warning, 4 * MINUTE), []);
        assert_eq!(
            watched.shows(Signal::Critical, 2 * MINUTE),
            [Event::Alert(HealthAlert::HealthCritical)]
        );
        assert_eq!(watched.shows(Signal::Warning, DAY), []);
        assert_eq!(watched.shows(Signal::Critical, DAY), []);
    }

    #[test]
    fn ten_clear_minutes_recover_it_once_and_a_later_breach_alerts_again() {
        let mut watched = Watched::new();
        watched.shows(Signal::Warning, 6 * MINUTE);
        assert_eq!(watched.shows(Signal::Clear, 10 * MINUTE), []);
        assert_eq!(watched.shows(Signal::Clear, DAY), [Event::Recovered]);
        assert_eq!(
            watched.shows(Signal::Warning, 6 * MINUTE),
            [Event::Alert(HealthAlert::HealthWarning)]
        );
    }

    #[test]
    fn hovering_at_the_threshold_neither_recovers_nor_alerts_again() {
        let mut watched = Watched::new();
        watched.shows(Signal::Warning, 6 * MINUTE);
        for _ in 0..20 {
            assert_eq!(watched.shows(Signal::Clear, 9 * MINUTE), []);
            assert_eq!(watched.shows(Signal::Unsettled, MINUTE), []);
            assert_eq!(watched.shows(Signal::Warning, 9 * MINUTE), []);
        }
    }

    #[test]
    fn a_restart_that_works_sends_nothing() {
        let mut watched = Watched::new();
        assert_eq!(watched.shows(Signal::BeingRestarted, 25 * MINUTE), []);
        assert_eq!(watched.shows(Signal::Clear, DAY), []);
    }

    #[test]
    fn a_restarter_that_gives_up_alerts_at_once_and_only_once() {
        let mut watched = Watched::new();
        watched.shows(Signal::BeingRestarted, 65 * MINUTE);
        assert_eq!(
            watched.shows(Signal::RestarterGaveUp, DAY),
            [Event::Alert(HealthAlert::RestarterExhausted)]
        );
        assert_eq!(watched.shows(Signal::Critical, DAY), []);
    }
}
