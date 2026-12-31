use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::install::{
    Clock, ContainerRuntime, CoreHealth, HealthView, ImagePull, RunningService, ServiceContainer,
};

type PauseHook = Box<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
pub struct FakeRuntime {
    log: Mutex<Vec<String>>,
    paused: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    failing: Mutex<Vec<String>>,
    on_pause: Mutex<Option<PauseHook>>,
    container: Mutex<Option<ServiceContainer>>,
}

impl FakeRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn log(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }

    pub fn paused(&self) -> Vec<String> {
        self.paused.lock().expect("paused").clone()
    }

    pub fn stopped(&self) -> Vec<String> {
        self.stopped.lock().expect("stopped").clone()
    }

    pub fn fail_next(&self, call: &str) {
        self.failing.lock().expect("failing").push(call.to_string());
    }

    pub fn has_container(&self, container: Option<ServiceContainer>) {
        *self.container.lock().expect("container") = container;
    }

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

    fn container(&self, _service: &str) -> Result<Option<ServiceContainer>, String> {
        Ok(self.container.lock().expect("container").clone())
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

    fn remove_images_except(
        &self,
        repository: &str,
        _keep: &[&str],
    ) -> Result<Vec<String>, String> {
        self.call(format!("remove-images {repository}"))
            .map(|()| Vec::new())
    }

    fn recreate(&self, service: &str, _digest: &str, _pull: ImagePull) -> Result<(), String> {
        self.call(format!("recreate {service}"))?;
        self.stopped
            .lock()
            .expect("stopped")
            .retain(|name| name != service);
        Ok(())
    }

    fn definition_hashes(&self) -> Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    fn rerun_matter_trust_roots(&self, _script: &std::path::Path) -> Result<(), String> {
        self.call("rerun-matter-trust-roots".to_string())
    }

    fn enable_host_binary(&self, _binary: crate::HostBinary) -> Result<(), String> {
        Ok(())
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
        crate::HostBinary::Restarter => "restarter",
    }
}
