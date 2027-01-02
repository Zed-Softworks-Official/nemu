mod condition;
mod signals;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::capabilities::admission_journal::write_fsynced;
pub(crate) use condition::{Condition, Signal};
use condition::{Event, State};
pub(crate) use signals::{Vitals, read_signals};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthAlert {
    HealthRecovered,
    HealthWarning,
    HealthCritical,
    RestarterExhausted,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    alerted: Vec<Condition>,
    unsent: Option<HealthAlert>,
    owners_told: bool,
}

#[derive(Debug, Default)]
struct Book {
    states: HashMap<Condition, State>,
    unsent: Option<HealthAlert>,
    owners_told: bool,
}

impl Book {
    fn reopen(kept: Kept) -> Self {
        Self {
            states: kept
                .alerted
                .into_iter()
                .map(|condition| (condition, State::Alerted))
                .collect(),
            unsent: kept.unsent,
            owners_told: kept.owners_told,
        }
    }

    fn kept(&self) -> Kept {
        let mut alerted: Vec<Condition> = self
            .states
            .iter()
            .filter(|(_, state)| state.is_alerted())
            .map(|(condition, _)| *condition)
            .collect();
        alerted.sort_by_key(|condition| format!("{condition:?}"));
        Kept {
            alerted,
            unsent: self.unsent,
            owners_told: self.owners_told,
        }
    }

    fn any_alerted(&self) -> bool {
        self.states.values().any(|state| state.is_alerted())
    }

    fn observe(&mut self, mut signals: HashMap<Condition, Signal>, now: Duration) {
        for condition in self.states.keys() {
            signals.entry(*condition).or_insert(Signal::Clear);
        }
        let mut worst = None;
        let mut recovered = false;
        for (condition, signal) in signals {
            let state = self.states.entry(condition).or_insert(State::Healthy);
            let (next, event) = state.next(signal, now);
            *state = next;
            match event {
                Some(Event::Alert(alert)) => worst = worst.max(Some(alert)),
                Some(Event::Recovered) => recovered = true,
                None => {}
            }
        }
        if worst.is_some() {
            self.unsent = self.unsent.max(worst);
        } else if recovered && !self.any_alerted() {
            self.unsent = self.owners_told.then_some(HealthAlert::HealthRecovered);
        }
    }

    fn sent(&mut self, alert: HealthAlert) {
        self.owners_told = alert != HealthAlert::HealthRecovered;
        if self.unsent == Some(alert) {
            self.unsent = None;
        }
        if self.owners_told && self.unsent.is_none() && !self.any_alerted() {
            self.unsent = Some(HealthAlert::HealthRecovered);
        }
    }
}

#[derive(Debug)]
struct Open {
    book: Book,
    on_disk: Kept,
}

#[derive(Debug)]
pub struct HealthAlerts {
    path: PathBuf,
    open: Mutex<Open>,
}

impl HealthAlerts {
    pub(crate) fn kept_at(path: PathBuf) -> Self {
        let on_disk = read_kept(&path);
        Self {
            path,
            open: Mutex::new(Open {
                book: Book::reopen(on_disk.clone()),
                on_disk,
            }),
        }
    }

    pub(crate) fn observe(&self, signals: HashMap<Condition, Signal>, now: Duration) {
        let mut open = self.open();
        open.book.observe(signals, now);
        self.keep(&mut open);
    }

    pub fn unsent(&self) -> Option<HealthAlert> {
        self.open().book.unsent
    }

    pub fn sent(&self, alert: HealthAlert) {
        let mut open = self.open();
        open.book.sent(alert);
        self.keep(&mut open);
    }

    fn open(&self) -> MutexGuard<'_, Open> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn keep(&self, open: &mut Open) {
        let kept = open.book.kept();
        if kept == open.on_disk {
            return;
        }
        let written = serde_json::to_string(&kept)
            .map_err(std::io::Error::other)
            .and_then(|contents| write_fsynced(&self.path, &contents));
        match written {
            Ok(()) => open.on_disk = kept,
            Err(error) => tracing::warn!(%error, "could not keep the Controller health alerts"),
        }
    }
}

fn read_kept(path: &std::path::Path) -> Kept {
    let contents = match std::fs::read(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Kept::default(),
        Err(error) => {
            tracing::warn!(%error, "could not read the Controller health alerts");
            return Kept::default();
        }
    };
    serde_json::from_slice(&contents).unwrap_or_else(|error| {
        tracing::warn!(%error, "the kept Controller health alerts are unreadable");
        Kept::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::Service;
    use crate::test_support::test_file;

    const MINUTE: u64 = 60;
    const ZIGBEE: Condition = Condition::Service(Service::Zigbee);

    struct Controller {
        alerts: HealthAlerts,
        now: Duration,
        online: bool,
        pushes: Vec<HealthAlert>,
    }

    impl Controller {
        fn new() -> Self {
            Self {
                alerts: HealthAlerts::kept_at(test_file("health.alerts")),
                now: Duration::ZERO,
                online: true,
                pushes: Vec::new(),
            }
        }

        fn run(&mut self, minutes: u64, signals: &[(Condition, Signal)]) {
            for _ in 0..minutes * 4 {
                self.alerts
                    .observe(signals.iter().copied().collect(), self.now);
                self.now += Duration::from_secs(MINUTE / 4);
                if let Some(alert) = self.alerts.unsent().filter(|_| self.online) {
                    self.pushes.push(alert);
                    self.alerts.sent(alert);
                }
            }
        }

        fn restart(&mut self) {
            self.alerts = HealthAlerts::kept_at(self.alerts.path.clone());
            self.now = Duration::ZERO;
        }

        fn pushes(&mut self) -> Vec<HealthAlert> {
            std::mem::take(&mut self.pushes)
        }
    }

    #[test]
    fn a_core_restart_neither_repeats_an_alert_nor_loses_its_recovery() {
        let mut controller = Controller::new();
        controller.run(6, &[(Condition::Disk, Signal::Warning)]);
        assert_eq!(controller.pushes(), [HealthAlert::HealthWarning]);

        controller.restart();
        controller.run(60, &[(Condition::Disk, Signal::Critical)]);
        assert_eq!(controller.pushes(), []);

        controller.run(9, &[(Condition::Disk, Signal::Clear)]);
        controller.restart();
        controller.run(9, &[(Condition::Disk, Signal::Clear)]);
        assert_eq!(controller.pushes(), []);
        controller.run(60, &[(Condition::Disk, Signal::Clear)]);
        assert_eq!(controller.pushes(), [HealthAlert::HealthRecovered]);
    }

    #[test]
    fn an_alert_core_could_not_send_survives_a_restart() {
        let mut controller = Controller::new();
        controller.online = false;
        controller.run(6, &[(Condition::Memory, Signal::Critical)]);
        controller.restart();
        controller.online = true;
        controller.run(6, &[(Condition::Memory, Signal::Critical)]);
        assert_eq!(controller.pushes(), [HealthAlert::HealthCritical]);
    }

    #[test]
    fn conditions_that_alert_together_send_one_push_of_the_worst() {
        let mut controller = Controller::new();
        controller.run(
            30,
            &[
                (Condition::Cpu, Signal::Warning),
                (Condition::Memory, Signal::Critical),
            ],
        );
        assert_eq!(controller.pushes(), [HealthAlert::HealthCritical]);
    }

    #[test]
    fn recovery_waits_for_every_alerted_condition() {
        let mut controller = Controller::new();
        controller.run(6, &[(ZIGBEE, Signal::Critical)]);
        controller.run(
            6,
            &[
                (ZIGBEE, Signal::Critical),
                (Condition::Disk, Signal::Warning),
            ],
        );
        assert_eq!(
            controller.pushes(),
            [HealthAlert::HealthCritical, HealthAlert::HealthWarning]
        );

        controller.run(
            30,
            &[(ZIGBEE, Signal::Clear), (Condition::Disk, Signal::Warning)],
        );
        assert_eq!(controller.pushes(), []);
        controller.run(
            30,
            &[(ZIGBEE, Signal::Clear), (Condition::Disk, Signal::Clear)],
        );
        assert_eq!(controller.pushes(), [HealthAlert::HealthRecovered]);
    }

    #[test]
    fn a_problem_that_came_and_went_offline_sends_nothing() {
        let mut controller = Controller::new();
        controller.online = false;
        controller.run(6, &[(Condition::Cpu, Signal::Warning)]);
        controller.run(11, &[(Condition::Cpu, Signal::Clear)]);
        controller.online = true;
        controller.run(60, &[(Condition::Cpu, Signal::Clear)]);
        assert_eq!(controller.pushes(), []);
    }

    #[test]
    fn a_recovery_during_the_send_still_follows_the_alert() {
        let mut controller = Controller::new();
        controller.online = false;
        controller.run(6, &[(Condition::Cpu, Signal::Warning)]);
        let sending = controller.alerts.unsent().unwrap();
        controller.run(11, &[(Condition::Cpu, Signal::Clear)]);
        controller.alerts.sent(sending);
        controller.online = true;
        controller.run(1, &[(Condition::Cpu, Signal::Clear)]);
        assert_eq!(controller.pushes(), [HealthAlert::HealthRecovered]);
    }

    #[test]
    fn a_service_core_no_longer_reports_counts_as_recovered() {
        let mut controller = Controller::new();
        controller.run(6, &[(Condition::Service(Service::Wifi), Signal::Critical)]);
        controller.run(11, &[]);
        assert_eq!(
            controller.pushes(),
            [HealthAlert::HealthCritical, HealthAlert::HealthRecovered]
        );
    }

    #[test]
    fn the_trigger_names_match_the_cloud() {
        let names = [
            HealthAlert::HealthWarning,
            HealthAlert::HealthCritical,
            HealthAlert::RestarterExhausted,
            HealthAlert::HealthRecovered,
        ]
        .map(|alert| serde_json::to_value(alert).unwrap());
        assert_eq!(
            names,
            [
                "health_warning",
                "health_critical",
                "restarter_exhausted",
                "health_recovered"
            ]
        );
    }
}
