use std::sync::Arc;
use std::time::Duration;

use crate::policy::Policy;
use crate::restarter::{Restarter, Trigger};
use crate::service::Service;

const LOOK_EVERY: Duration = Duration::from_secs(15);

pub struct AutomaticRestarts {
    restarter: Arc<Restarter>,
    policy: Policy,
}

impl AutomaticRestarts {
    pub fn new(restarter: Arc<Restarter>) -> Self {
        Self {
            restarter,
            policy: Policy::default(),
        }
    }

    pub fn run(mut self) {
        loop {
            self.look();
            self.restarter.host().sleep(LOOK_EVERY);
        }
    }

    fn look(&mut self) {
        if self.restarter.must_wait() {
            self.policy.count_afresh();
            return;
        }
        let host = self.restarter.host();
        let records_before = self.restarter.records();
        let readings = host.read(&Service::ALL);
        self.restarter.forget_attempts(&readings, &records_before);
        let records = self.restarter.records();
        let Some(service) = self.policy.observe(host.uptime(), &readings, &records) else {
            return;
        };
        eprintln!("restarter: {service:?} runs but has stopped answering, restarting it");
        if let Err(refusal) = self.restarter.restart(service, Trigger::Automatic) {
            eprintln!("restarter: {service:?} was not restarted: {refusal:?}");
            self.policy.count_afresh();
        }
    }
}

#[cfg(test)]
#[path = "automatic_tests.rs"]
mod tests;
