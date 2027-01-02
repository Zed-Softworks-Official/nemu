use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::install::{
    Clock, ContainerRuntime, CoreHealth, HealthView, ImagePull, RunningService, ServiceContainer,
};

use crate::system_slot::{RunningSlot, SystemSlot, SystemSlots};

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

    fn host_unit_outdated(&self, _binary: crate::HostBinary) -> bool {
        false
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
        if !self.paused().iter().any(|paused| paused == service) {
            return Err(format!("{service} is not paused"));
        }
        self.paused
            .lock()
            .expect("paused")
            .retain(|paused| paused != service);
        Ok(())
    }

    fn running(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }

    fn host_binary_runs(&self, _binary: crate::HostBinary) -> bool {
        true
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
        if let Some(paused) = self
            .paused()
            .iter()
            .find(|paused| services.contains(&paused.as_str()))
        {
            return Err(format!("cannot start {paused}, which is paused"));
        }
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
            commissioning: false,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlotContent {
    Bundle(Vec<u8>),
    HalfWritten,
}

type SlotHook = Arc<dyn Fn(&str) + Send + Sync>;

pub struct FakeSlots {
    active: Mutex<SystemSlot>,
    default: Mutex<SystemSlot>,
    next: Mutex<Option<SystemSlot>>,
    restarting: AtomicBool,
    contents: Mutex<BTreeMap<SystemSlot, SlotContent>>,
    log: Mutex<Vec<String>>,
    failing: Mutex<Vec<String>>,
    hook: Mutex<Option<SlotHook>>,
}

impl Default for FakeSlots {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeSlots {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(SystemSlot::A),
            default: Mutex::new(SystemSlot::A),
            next: Mutex::default(),
            restarting: AtomicBool::new(false),
            contents: Mutex::default(),
            log: Mutex::default(),
            failing: Mutex::default(),
            hook: Mutex::default(),
        }
    }

    pub fn runs(&self, active: SystemSlot, default: SystemSlot) {
        *self.active.lock().expect("active") = active;
        *self.default.lock().expect("default") = default;
    }

    pub fn is_restarting(&self) -> bool {
        self.restarting.load(Ordering::SeqCst)
    }

    pub fn forget_selection(&self) {
        *self.next.lock().expect("next") = None;
    }

    pub fn start_up(&self) -> SystemSlot {
        self.restarting.store(false, Ordering::SeqCst);
        let (_, default) = self.active_and_default();
        let started = self.next.lock().expect("next").take().unwrap_or(default);
        *self.active.lock().expect("active") = started;
        started
    }

    pub fn active_and_default(&self) -> (SystemSlot, SystemSlot) {
        (
            *self.active.lock().expect("active"),
            *self.default.lock().expect("default"),
        )
    }

    pub fn content(&self, slot: SystemSlot) -> Option<SlotContent> {
        self.contents.lock().expect("contents").get(&slot).cloned()
    }

    pub fn log(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }

    pub fn fail_next(&self, call: &str) {
        self.failing.lock().expect("failing").push(call.to_string());
    }

    pub fn stop_failing(&self) {
        self.failing.lock().expect("failing").clear();
    }

    pub fn on_call(&self, hook: impl Fn(&str) + Send + Sync + 'static) {
        *self.hook.lock().expect("hook") = Some(Arc::new(hook));
    }

    fn call(&self, line: String) -> Result<(), String> {
        self.log.lock().expect("log").push(line.clone());
        let hook = self.hook.lock().expect("hook").clone();
        if let Some(hook) = hook {
            hook(&line);
        }
        let mut failing = self.failing.lock().expect("failing");
        match failing.iter().position(|call| line.starts_with(call)) {
            Some(index) => {
                failing.remove(index);
                Err(format!("{line} failed"))
            }
            None => Ok(()),
        }
    }

    fn fill(&self, slot: SystemSlot, content: SlotContent) {
        self.contents
            .lock()
            .expect("contents")
            .insert(slot, content);
    }
}

impl SystemSlots for FakeSlots {
    fn running(&self) -> Result<RunningSlot, String> {
        self.call("running".to_string())?;
        let (slot, default) = self.active_and_default();
        Ok(RunningSlot {
            slot,
            trial: slot != default,
        })
    }

    fn write_spare(
        &self,
        bundle: &Path,
        slot_hash: &str,
        percent_done: &mut dyn FnMut(u64),
    ) -> Result<(), String> {
        let bytes = std::fs::read(bundle).map_err(|error| error.to_string())?;
        let spare = self.active_and_default().1.other();
        self.fill(spare, SlotContent::HalfWritten);
        percent_done(50);
        self.call(format!("write {slot_hash}"))?;
        self.fill(spare, SlotContent::Bundle(bytes));
        Ok(())
    }

    fn restart_into_spare(&self) -> Result<(), String> {
        self.call("restart into spare".to_string())?;
        let spare = self.active_and_default().1.other();
        *self.next.lock().expect("next") = Some(spare);
        self.restarting.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn confirm(&self) -> Result<(), String> {
        self.call("confirm".to_string())?;
        let (active, _) = self.active_and_default();
        *self.default.lock().expect("default") = active;
        Ok(())
    }

    fn restart(&self) -> Result<(), String> {
        self.call("restart".to_string())?;
        self.restarting.store(true, Ordering::SeqCst);
        Ok(())
    }
}

fn restart_name(binary: crate::HostBinary) -> &'static str {
    match binary {
        crate::HostBinary::LogReader => "log-reader",
        crate::HostBinary::Archiver => "archiver",
        crate::HostBinary::Restarter => "restarter",
    }
}
