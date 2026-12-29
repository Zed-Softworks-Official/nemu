use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::host::{Answer, Host, Reading};
use crate::service::Service;

type OnRestart = Box<dyn Fn(Service, Duration) -> Result<(), String> + Send>;

struct World {
    uptime: Duration,
    answers: BTreeMap<Service, Answer>,
    comes_back_at: BTreeMap<Service, Duration>,
    restarted: Vec<Service>,
    on_restart: Option<OnRestart>,
    held: bool,
}

#[derive(Clone)]
pub(crate) struct FakeHost(Arc<(Mutex<World>, Condvar)>);

pub(crate) const BOOTED_AT: u64 = 1_798_000_000;

impl FakeHost {
    pub(crate) fn new() -> Self {
        Self(Arc::new((
            Mutex::new(World {
                uptime: Duration::ZERO,
                answers: BTreeMap::new(),
                comes_back_at: BTreeMap::new(),
                restarted: Vec::new(),
                on_restart: None,
                held: false,
            }),
            Condvar::new(),
        )))
    }

    fn world(&self) -> std::sync::MutexGuard<'_, World> {
        self.0.0.lock().unwrap()
    }

    pub(crate) fn answers(&self, service: Service, answer: Answer) {
        self.world().answers.insert(service, answer);
    }

    pub(crate) fn comes_back_after(&self, service: Service, after: Duration) {
        let mut world = self.world();
        let at = world.uptime + after;
        world.comes_back_at.insert(service, at);
    }

    pub(crate) fn on_restart(
        &self,
        hook: impl Fn(Service, Duration) -> Result<(), String> + Send + 'static,
    ) {
        self.world().on_restart = Some(Box::new(hook));
    }

    pub(crate) fn hold_the_clock(&self) {
        self.world().held = true;
    }

    pub(crate) fn release_the_clock(&self) {
        self.world().held = false;
        self.0.1.notify_all();
    }

    pub(crate) fn restarted(&self) -> Vec<Service> {
        self.world().restarted.clone()
    }
}

impl Host for FakeHost {
    fn read(&self, services: &[Service]) -> BTreeMap<Service, Reading> {
        let world = self.world();
        services
            .iter()
            .map(|service| {
                let back = world
                    .comes_back_at
                    .get(service)
                    .is_some_and(|at| world.uptime >= *at);
                let answers = if back {
                    Answer::Yes
                } else {
                    *world.answers.get(service).unwrap_or(&Answer::No)
                };
                (
                    *service,
                    Reading {
                        instance: None,
                        answers,
                    },
                )
            })
            .collect()
    }

    fn restart(&self, service: Service, within: Duration) -> Result<(), String> {
        let mut world = self.world();
        world.restarted.push(service);
        world
            .on_restart
            .as_ref()
            .map_or(Ok(()), |hook| hook(service, within))
    }

    fn unix_time(&self) -> u64 {
        BOOTED_AT + self.world().uptime.as_secs()
    }

    fn uptime(&self) -> Duration {
        self.world().uptime
    }

    fn sleep(&self, duration: Duration) {
        let (_, released) = &*self.0;
        let mut world = released
            .wait_while(self.world(), |world| world.held)
            .unwrap();
        world.uptime += duration;
    }
}
