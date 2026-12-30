use std::collections::BTreeMap;
use std::time::Duration;

use crate::host::{Answer, Reading};
use crate::restarter::{Records, running};
use crate::service::Service;

const fn minutes(minutes: u64) -> Duration {
    Duration::from_secs(minutes * 60)
}

const HUNG_AFTER: Duration = minutes(5);
const WAITS: [Duration; 3] = [HUNG_AFTER, minutes(15), minutes(45)];

pub(crate) fn wait_before(attempts: u8) -> Option<Duration> {
    WAITS.get(usize::from(attempts)).copied()
}

struct Hung {
    instance: String,
    since: Duration,
}

struct Clock {
    last_restart: Option<u64>,
    waiting_since: Duration,
    hung: Option<Hung>,
}

impl Clock {
    fn is_due(&self, now: Duration, attempts: u8) -> bool {
        wait_before(attempts).is_some_and(|wait| now - self.waiting_since >= wait)
            && self
                .hung
                .as_ref()
                .is_some_and(|hung| now - hung.since >= HUNG_AFTER)
    }
}

#[derive(Default)]
pub(crate) struct Policy {
    clocks: BTreeMap<Service, Clock>,
}

impl Policy {
    pub(crate) fn observe(
        &mut self,
        now: Duration,
        readings: &BTreeMap<Service, Reading>,
        records: &Records,
    ) -> Option<Service> {
        let restarting = running(records);
        let mut due = None;
        for service in Service::ALL {
            let record = records.get(&service);
            let last_restart = record.map(|record| record.latest.started_at);
            let clock = self.clocks.entry(service).or_insert(Clock {
                last_restart,
                waiting_since: now,
                hung: None,
            });
            if clock.last_restart != last_restart {
                clock.last_restart = last_restart;
                clock.waiting_since = now;
            }
            clock.hung = hung_instance(service, readings)
                .filter(|_| restarting != Some(service))
                .map(|instance| match clock.hung.take() {
                    Some(hung) if hung.instance == instance => hung,
                    _ => Hung {
                        instance: instance.to_string(),
                        since: now,
                    },
                });
            if clock.is_due(now, record.map_or(0, |record| record.attempts)) {
                due = due.or(Some(service));
            }
        }
        due.filter(|_| restarting.is_none())
    }

    pub(crate) fn count_afresh(&mut self) {
        for clock in self.clocks.values_mut() {
            clock.hung = None;
        }
    }
}

fn hung_instance(service: Service, readings: &BTreeMap<Service, Reading>) -> Option<&str> {
    let answers = |service| readings.get(service).map(|reading| reading.answers);
    let reading = readings.get(&service)?;
    let may_be_hung = reading.answers == Answer::No
        && service
            .row()
            .depends_on
            .iter()
            .all(|dependency| answers(dependency) == Some(Answer::Yes));
    reading.instance.as_deref().filter(|_| may_be_hung)
}
