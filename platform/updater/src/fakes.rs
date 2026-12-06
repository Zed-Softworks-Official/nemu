//! Fakes of the host the Updater drives, for crates that share its container
//! runtime abstraction (the Archiver, ADR-0049). Enabled by `test-support`.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::install::{Clock, ContainerRuntime, CoreHealth, HealthView, ImagePull, RunningService};

type PauseHook = Box<dyn Fn(&str) + Send + Sync>;

/// A container runtime that records each call. A call named with
/// [`FakeRuntime::fail_next`] fails once.
#[derive(Default)]
pub struct FakeRuntime {
    log: Mutex<Vec<String>>,
    paused: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    failing: Mutex<Vec<String>>,
    on_pause: Mutex<Option<PauseHook>>,
}

impl FakeRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    /// Every call so far, as `"<operation> <services>"`.
    pub fn log(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }

    /// Services paused now.
    pub fn paused(&self) -> Vec<String> {
        self.paused.lock().expect("paused").clone()
    }

    /// Services stopped now.
    pub fn stopped(&self) -> Vec<String> {
        self.stopped.lock().expect("stopped").clone()
    }

    /// The next call whose log line starts with `call` fails.
    pub fn fail_next(&self, call: &str) {
        self.failing.lock().expect("failing").push(call.to_string());
    }

    /// Runs `hook` with the service name while it is paused.
    pub fn on_pause(&self, hook: impl Fn(&str) + Send + Sync + 'static) {
        *self.on_pause.lock().expect("hook") = Some(Box::new(hook));
    }

    fn call(&self, line: String) -> Result<(), String> {
        self.log.lock().expect("log").push(line.clone());
        let mut failing = self.failing.lock().expect("failing");
        if let Some(index) = failing
            .iter()
            .position(|call| line.starts_with(call.as_str()))
        {
            failing.remove(index);
            return Err(format!("{line} failed"));
        }
        Ok(())
    }
}

impl ContainerRuntime for FakeRuntime {
    fn services(&self) -> Result<Vec<RunningService>, String> {
        Ok(Vec::new())
    }

    fn quiesce(&self) -> Result<(), String> {
        self.call("quiesce".to_string())
    }

    fn resume(&self) -> Result<(), String> {
        self.call("resume".to_string())
    }

    fn pull(&self, reference: &str) -> Result<(), String> {
        self.call(format!("pull {reference}"))
    }

    fn recreate(&self, service: &str, _digest: &str, _pull: ImagePull) -> Result<(), String> {
        self.call(format!("recreate {service}"))
    }

    fn definition_hashes(&self) -> Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    fn rerun_matter_trust_roots(&self, _script: &std::path::Path) -> Result<(), String> {
        self.call("rerun-matter-trust-roots".to_string())
    }

    fn restart_host_binary(&self, binary: crate::HostBinary) -> Result<(), String> {
        self.call(format!("restart-{}", restart_name(binary)))
    }

    fn pause(&self, service: &str) -> Result<(), String> {
        self.call(format!("pause {service}"))?;
        self.paused
            .lock()
            .expect("paused")
            .push(service.to_string());
        if let Some(hook) = self.on_pause.lock().expect("hook").as_ref() {
            hook(service);
        }
        Ok(())
    }

    fn unpause(&self, service: &str) -> Result<(), String> {
        self.call(format!("unpause {service}"))?;
        self.paused
            .lock()
            .expect("paused")
            .retain(|paused| paused != service);
        Ok(())
    }

    fn stop(&self, services: &[&str]) -> Result<(), String> {
        self.call(format!("stop {}", services.join(" ")))?;
        let mut stopped = self.stopped.lock().expect("stopped");
        for service in services {
            if !stopped.iter().any(|name| name == service) {
                stopped.push((*service).to_string());
            }
        }
        Ok(())
    }

    fn start(&self, services: &[&str]) -> Result<(), String> {
        self.call(format!("start {}", services.join(" ")))?;
        self.stopped
            .lock()
            .expect("stopped")
            .retain(|name| !services.contains(&name.as_str()));
        Ok(())
    }
}

/// Core health that is either fully up or not answering.
pub struct FakeHealth {
    healthy: AtomicBool,
}

impl FakeHealth {
    pub fn healthy() -> Self {
        Self {
            healthy: AtomicBool::new(true),
        }
    }

    pub fn set_healthy(&self, healthy: bool) {
        self.healthy.store(healthy, Ordering::SeqCst);
    }

    fn view(&self) -> HealthView {
        let up = self.healthy.load(Ordering::SeqCst);
        HealthView {
            answered: up,
            postgres_ok: up,
            mosquitto_ok: up,
            zigbee_online: up,
            matter_online: up,
            internet_reachable: up,
            convex_reachable: up,
            devices_online: up,
            log_reader_answers: up,
        }
    }
}

impl CoreHealth for FakeHealth {
    fn before_install(&self) -> HealthView {
        self.view()
    }

    fn during_gate(&self, _at_seconds: u64) -> HealthView {
        self.view()
    }
}

/// A clock whose waits return at once, having moved to the deadline.
#[derive(Default)]
pub struct FakeClock {
    now: AtomicU64,
}

impl FakeClock {
    pub fn at(now: u64) -> Self {
        Self {
            now: AtomicU64::new(now),
        }
    }
}

impl Clock for FakeClock {
    fn now(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }

    fn wait_until(&self, deadline: u64) -> bool {
        self.now.fetch_max(deadline, Ordering::SeqCst);
        true
    }
}

fn restart_name(binary: crate::HostBinary) -> &'static str {
    match binary {
        crate::HostBinary::LogReader => "log-reader",
        crate::HostBinary::Archiver => "archiver",
    }
}
