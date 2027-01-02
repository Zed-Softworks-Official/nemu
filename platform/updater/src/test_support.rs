use std::cell::Cell;
use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Read};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::SigningKey;

use crate::boot::Boot;
use crate::fakes::FakeSlots;
use crate::install::{
    BINARY_DIR, GENERATION_FILE, HealthView, ImagePull, InstallEnv, InstallError, MAINTENANCE_FILE,
    RunningService, SNAPSHOT_DIR, SpaceReport, UpdaterArch, hourly_check, install,
    install_missing_host_binaries,
};
use crate::manifest::{
    ManifestHost, ManifestHostError, ReleaseManifest, ServiceImage, SettingMigration, StackFile,
    UpdaterBinaries, sign_manifest,
};
use crate::os_manifest::{
    OsBoardFiles, OsBundle, OsChannelManifest, OsFile, OsManifest, OsVersion, sign_os_manifest,
};
use crate::os_release::OsHost;
use crate::os_update::{Downloads, OsUpdateEnv};
use crate::version::PlatformVersion;
use crate::{RELEASE_SERVICES, ReleaseChannel, installed_release_path};

pub(crate) const PREVIOUS_UPDATER: &[u8] = b"previous-updater";
pub(crate) const CURRENT_PIN: &str = "updater/release-public-key";
pub(crate) const PREVIOUS_WRAPPER: &str = "updater/previous-wrapper";
pub(crate) const AMD64_UPDATER: &[u8] = b"amd64-generation-2";
pub(crate) const ARM64_UPDATER: &[u8] = b"arm64-generation-2";
pub(crate) const PREVIOUS_LOG_READER: &[u8] = b"previous-log-reader";
pub(crate) const PREVIOUS_HOST_BINARY: &[u8] = b"previous-host-binary";
pub(crate) const AMD64_HOST_BINARY: &[u8] = b"amd64-host-binary-2";
pub(crate) const AMD64_LOG_READER: &[u8] = b"amd64-log-reader-2";
pub(crate) const MATTER_WRITTEN_BY: &str = "volumes/matter/written-by";
pub(crate) const GIB: u64 = 1024 * 1024 * 1024;

pub(crate) struct TempHome(PathBuf);

impl TempHome {
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("nemu-updater-install-{nanos}-{n}"));
        fs::create_dir_all(&path).expect("temp home");
        Self(path)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct FakeHost {
    pub(crate) manifests: Vec<(ReleaseChannel, Vec<u8>)>,
}

impl ManifestHost for FakeHost {
    fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        Ok(self
            .manifests
            .iter()
            .find(|(stored, _)| *stored == channel)
            .map(|(_, bytes)| bytes.clone()))
    }
}

pub(crate) type DuringGateHook = Box<dyn Fn(u64) + Send>;
pub(crate) type Observer = Box<dyn Fn() + Send>;

struct Killed;

thread_local! {
    static SYNCS: Cell<u64> = const { Cell::new(0) };
    static DIE_BEFORE_SYNC: Cell<bool> = const { Cell::new(false) };
    static MOMENTS_LEFT: Cell<Option<usize>> = const { Cell::new(None) };
}

pub(crate) fn moment() {
    match MOMENTS_LEFT.get() {
        Some(0) => {
            MOMENTS_LEFT.set(None);
            resume_unwind(Box::new(Killed));
        }
        left => MOMENTS_LEFT.set(left.map(|left| left - 1)),
    }
}

pub(crate) fn die_after(moments: Option<usize>) {
    MOMENTS_LEFT.set(moments);
}

pub(crate) fn is_about_to_die() -> bool {
    MOMENTS_LEFT.get().is_some()
}

pub(crate) fn lived<T>(run: impl FnOnce() -> T) -> Option<T> {
    match catch_unwind(AssertUnwindSafe(run)) {
        Ok(value) => Some(value),
        Err(cause) if cause.is::<Killed>() => None,
        Err(cause) => resume_unwind(cause),
    }
}

pub(crate) fn syncing() {
    moment();
    if DIE_BEFORE_SYNC.take() {
        resume_unwind(Box::new(Killed));
    }
    SYNCS.set(SYNCS.get() + 1);
}

pub(crate) fn kill_before_sync<T>(run: impl FnOnce() -> T) {
    DIE_BEFORE_SYNC.set(true);
    let Err(cause) = catch_unwind(AssertUnwindSafe(run)) else {
        panic!("the Updater never synced");
    };
    if !cause.is::<Killed>() {
        resume_unwind(cause);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Layers {
    WrittenAfterSync(u64),
    Damaged,
}

pub(crate) struct World {
    pub(crate) home: PathBuf,
    pub(crate) now: AtomicU64,
    pub(crate) horizon: AtomicU64,
    pub(crate) total: AtomicU64,
    pub(crate) free: AtomicU64,
    pub(crate) services: Mutex<Vec<RunningService>>,
    pub(crate) recreated: Mutex<Vec<(String, String)>>,
    pub(crate) resume_failures: AtomicU64,
    pub(crate) recreate_failures: AtomicU64,
    pub(crate) pull_failures: AtomicU64,
    pub(crate) unremovable_images: Mutex<Vec<String>>,
    pub(crate) binary_restart_failures: AtomicU64,
    pub(crate) missing_images: Mutex<Vec<String>>,
    pub(crate) images: Mutex<Vec<(String, String, u64)>>,
    layers: Mutex<HashMap<String, Layers>>,
    pub(crate) reran_trust_roots: AtomicBool,
    pub(crate) log: Mutex<Vec<String>>,
    pub(crate) before: Mutex<HealthView>,
    pub(crate) during: Mutex<Vec<(u64, HealthView)>>,
    pub(crate) enable_hook: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    pub(crate) during_hook: Mutex<Option<DuringGateHook>>,
    pub(crate) observer: Mutex<Option<Observer>>,
    pub(crate) clock_sync: Mutex<crate::ClockSync>,
    pub(crate) clock_step: AtomicU64,
    pub(crate) paused: AtomicBool,
    pub(crate) stopped: Mutex<Vec<String>>,
    pub(crate) docker_down: AtomicBool,
    pub(crate) unstartable: Mutex<Vec<String>>,
    pub(crate) host_binaries_down: Mutex<Vec<crate::HostBinary>>,
    pub(crate) outdated_units: Mutex<Vec<crate::HostBinary>>,
    kill_at: Mutex<Option<(String, usize)>>,
}

impl World {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            home: home.to_path_buf(),
            now: AtomicU64::new(0),
            horizon: AtomicU64::new(20_000),
            total: AtomicU64::new(100 * GIB),
            free: AtomicU64::new(80 * GIB),
            services: Mutex::new(Vec::new()),
            recreated: Mutex::new(Vec::new()),
            resume_failures: AtomicU64::new(0),
            recreate_failures: AtomicU64::new(0),
            pull_failures: AtomicU64::new(0),
            unremovable_images: Mutex::new(Vec::new()),
            binary_restart_failures: AtomicU64::new(0),
            missing_images: Mutex::new(Vec::new()),
            images: Mutex::new(Vec::new()),
            layers: Mutex::new(HashMap::new()),
            reran_trust_roots: AtomicBool::new(false),
            log: Mutex::new(Vec::new()),
            before: Mutex::new(healthy()),
            during: Mutex::new(vec![(0, healthy())]),
            enable_hook: Mutex::new(None),
            during_hook: Mutex::new(None),
            observer: Mutex::new(None),
            clock_sync: Mutex::new(crate::ClockSync::Synchronized),
            clock_step: AtomicU64::new(1),
            paused: AtomicBool::new(false),
            stopped: Mutex::new(Vec::new()),
            docker_down: AtomicBool::new(false),
            unstartable: Mutex::new(Vec::new()),
            host_binaries_down: Mutex::new(Vec::new()),
            outdated_units: Mutex::new(Vec::new()),
            kill_at: Mutex::new(None),
        }
    }

    pub(crate) fn kill<T>(&self, phase: &str, nth: usize, run: impl FnOnce() -> T) {
        *self.kill_at.lock().expect("kill") = Some((phase.to_string(), nth));
        match catch_unwind(AssertUnwindSafe(run)) {
            Ok(_) => panic!("the Updater never reached phase {nth} of {phase:?}"),
            Err(cause) if cause.is::<Killed>() => {}
            Err(cause) => resume_unwind(cause),
        }
    }

    fn die_if_killed(&self, phase: &str) {
        let mut kill_at = self.kill_at.lock().expect("kill");
        let Some((prefix, left)) = kill_at.as_mut() else {
            return;
        };
        if !phase.starts_with(prefix.as_str()) {
            return;
        }
        *left -= 1;
        if *left == 0 {
            *kill_at = None;
            drop(kill_at);
            resume_unwind(Box::new(Killed));
        }
    }

    pub(crate) fn power_cut(&self) {
        for layers in self.layers.lock().expect("layers").values_mut() {
            if *layers == Layers::WrittenAfterSync(SYNCS.get()) {
                *layers = Layers::Damaged;
            }
        }
        self.paused.store(false, Ordering::SeqCst);
    }

    fn runs_a_damaged_image(&self) -> bool {
        let layers = self.layers.lock().expect("layers");
        self.services
            .lock()
            .expect("services")
            .iter()
            .any(|running| layers.get(&running.digest) == Some(&Layers::Damaged))
    }

    pub(crate) fn containers_run(&self) -> bool {
        !self.paused.load(Ordering::SeqCst) && self.stopped.lock().expect("stopped").is_empty()
    }

    fn core_runs(&self) -> bool {
        let unstartable = self.unstartable.lock().expect("unstartable");
        let stopped = self.stopped.lock().expect("stopped");
        !self.paused.load(Ordering::SeqCst) && stopped.iter().all(|name| unstartable.contains(name))
    }

    fn docker(&self) -> Result<(), String> {
        if self.docker_down.load(Ordering::SeqCst) {
            return Err("docker is down".to_string());
        }
        Ok(())
    }

    fn mark_started(&self, services: &[&str]) {
        self.stopped
            .lock()
            .expect("stopped")
            .retain(|name| !services.contains(&name.as_str()));
    }

    fn matter_writes_its_data(&self) {
        let stopped = self.stopped.lock().expect("stopped");
        if self.paused.load(Ordering::SeqCst) || stopped.iter().any(|name| name == "nemu-matter") {
            return;
        }
        let services = self.services.lock().expect("services");
        if let Some(matter) = services
            .iter()
            .find(|running| running.service == "nemu-matter")
        {
            let _ = fs::write(self.home.join(MATTER_WRITTEN_BY), &matter.digest);
        }
    }

    pub(crate) fn note(&self, phase: &str) {
        self.write_log(phase);
        if let Some(observer) = self.observer.lock().expect("observer").as_ref() {
            observer();
        }
        self.matter_writes_its_data();
        self.die_if_killed(phase);
        moment();
    }

    fn write_log(&self, phase: &str) {
        let maintenance = self.home.join(MAINTENANCE_FILE).is_file();
        let snapshot = self.home.join(SNAPSHOT_DIR).is_dir();
        let generation = fs::read_to_string(self.home.join(GENERATION_FILE))
            .unwrap_or_default()
            .trim()
            .to_string();
        self.log.lock().expect("log").push(format!(
            "{phase} maintenance={maintenance} snapshot={snapshot} generation={generation}"
        ));
    }

    pub(crate) fn defined(&self, service: &str) -> Option<String> {
        let compose = fs::read_to_string(self.home.join("docker-compose.yml")).ok()?;
        let block = crate::host::service_block(&compose, service);
        if block.is_empty() {
            return None;
        }
        let env = fs::read_to_string(self.home.join(".env")).unwrap_or_default();
        let interpolated = env
            .lines()
            .filter(|line| {
                line.split_once('=')
                    .is_some_and(|(key, _)| block.contains(&format!("${{{key}")))
            })
            .fold(block.clone(), |hash, line| format!("{hash}\n{line}"));
        Some(interpolated)
    }

    pub(crate) fn created_from_stack_on_disk(&self) {
        let mut services = self.services.lock().expect("services");
        for running in services.iter_mut() {
            running.definition_hash = self.defined(&running.service);
        }
    }

    pub(crate) fn running_definition(&self, service: &str) -> Option<String> {
        self.services
            .lock()
            .expect("services")
            .iter()
            .find(|running| running.service == service)
            .and_then(|running| running.definition_hash.clone())
    }

    pub(crate) fn recreated_services(&self) -> Vec<String> {
        self.recreated
            .lock()
            .expect("recreated")
            .iter()
            .map(|(service, _)| service.clone())
            .collect()
    }
}

impl crate::ClockSyncSource for World {
    fn clock_sync(&self) -> crate::ClockSync {
        *self.clock_sync.lock().expect("clock sync")
    }
}

impl crate::install::ContainerRuntime for World {
    fn services(&self) -> Result<Vec<RunningService>, String> {
        Ok(self.services.lock().expect("services").clone())
    }

    fn container(
        &self,
        _service: &str,
    ) -> Result<Option<crate::install::ServiceContainer>, String> {
        Ok(None)
    }

    fn quiesce(&self) -> Result<(), String> {
        self.note("quiesce");
        if self.paused.swap(true, Ordering::SeqCst) {
            return Err("already paused".to_string());
        }
        Ok(())
    }

    fn resume(&self) -> Result<(), String> {
        self.note("resume");
        if self.resume_failures.load(Ordering::SeqCst) > 0 {
            self.resume_failures.fetch_sub(1, Ordering::SeqCst);
            return Err("resume failed".to_string());
        }
        self.paused.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn pull(&self, reference: &str) -> Result<(), String> {
        if let Some((_, digest)) = reference.split_once('@') {
            self.layers
                .lock()
                .expect("layers")
                .entry(digest.to_string())
                .or_insert(Layers::WrittenAfterSync(SYNCS.get()));
        }
        self.note(&format!("pull {reference}"));
        if self.pull_failures.load(Ordering::SeqCst) > 0 {
            self.pull_failures.fetch_sub(1, Ordering::SeqCst);
            return Err("pull failed".to_string());
        }
        if let Some((repository, digest)) = reference.split_once('@') {
            self.missing_images
                .lock()
                .expect("missing images")
                .retain(|missing| missing != digest);
            let mut images = self.images.lock().expect("images");
            if !images
                .iter()
                .any(|(stored, held, _)| stored == repository && held == digest)
            {
                images.push((repository.to_string(), digest.to_string(), 0));
            }
        }
        self.note(&format!("downloaded {reference}"));
        Ok(())
    }

    fn remove_images_except(&self, repository: &str, keep: &[&str]) -> Result<Vec<String>, String> {
        self.note(&format!("remove-images {repository}"));
        let mut freed = 0u64;
        let mut left = Vec::new();
        let unremovable = self.unremovable_images.lock().expect("unremovable images");
        self.images
            .lock()
            .expect("images")
            .retain(|(stored, digest, bytes)| {
                let superseded = stored == repository && !keep.contains(&digest.as_str());
                let removed = superseded && !unremovable.contains(digest);
                if superseded && !removed {
                    left.push(digest.clone());
                }
                if removed {
                    self.layers.lock().expect("layers").remove(digest);
                    freed = freed.saturating_add(*bytes);
                }
                !removed
            });
        self.free.fetch_add(freed, Ordering::SeqCst);
        Ok(left)
    }

    fn recreate(&self, service: &str, digest: &str, pull: ImagePull) -> Result<(), String> {
        self.note(&format!("recreate {service}"));
        let mut missing = self.missing_images.lock().expect("missing images");
        if missing.iter().any(|image| image == digest) {
            if pull == ImagePull::Never {
                return Err(format!("no image {digest} on the host"));
            }
            missing.retain(|image| image != digest);
            drop(missing);
            self.note(&format!("pull {service}@{digest}"));
        } else {
            drop(missing);
        }
        if self.recreate_failures.load(Ordering::SeqCst) > 0 {
            self.recreate_failures.fetch_sub(1, Ordering::SeqCst);
            return Err("recreate failed".to_string());
        }
        self.recreated
            .lock()
            .expect("recreated")
            .push((service.to_string(), digest.to_string()));
        self.mark_started(&[service]);
        let definition = self.defined(service);
        let mut services = self.services.lock().expect("services");
        match services
            .iter_mut()
            .find(|running| running.service == service)
        {
            Some(running) => {
                running.digest = digest.to_string();
                running.definition_hash = definition;
            }
            None => services.push(RunningService {
                service: service.to_string(),
                digest: digest.to_string(),
                mounted_stack_files: Vec::new(),
                definition_hash: definition,
            }),
        }
        Ok(())
    }

    fn definition_hashes(&self) -> Result<Vec<(String, String)>, String> {
        self.write_log("definitions");
        self.die_if_killed("definitions");
        Ok(RELEASE_SERVICES
            .iter()
            .filter_map(|service| {
                self.defined(service)
                    .map(|hash| ((*service).to_string(), hash))
            })
            .collect())
    }

    fn rerun_matter_trust_roots(&self, script: &Path) -> Result<(), String> {
        let _ = script;
        self.reran_trust_roots.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn pause(&self, service: &str) -> Result<(), String> {
        self.note(&format!("pause {service}"));
        Ok(())
    }

    fn unpause(&self, service: &str) -> Result<(), String> {
        self.note(&format!("unpause {service}"));
        Ok(())
    }

    fn stop(&self, services: &[&str]) -> Result<(), String> {
        self.note(&format!("stop {}", services.join(" ")));
        self.docker()?;
        self.paused.store(false, Ordering::SeqCst);
        self.stopped
            .lock()
            .expect("stopped")
            .extend(services.iter().map(|service| (*service).to_string()));
        Ok(())
    }

    fn running(&self) -> Result<Vec<String>, String> {
        self.note("running");
        self.docker()?;
        let stopped = self.stopped.lock().expect("stopped");
        let paused = self.paused.load(Ordering::SeqCst);
        Ok(RELEASE_SERVICES
            .iter()
            .map(|service| (*service).to_string())
            .filter(|service| !paused && !stopped.contains(service))
            .collect())
    }

    fn host_binary_runs(&self, binary: crate::HostBinary) -> bool {
        let down = self.host_binaries_down.lock().expect("host binaries");
        !down.contains(&binary)
    }

    fn start(&self, services: &[&str]) -> Result<(), String> {
        self.note(&format!("start {}", services.join(" ")));
        self.docker()?;
        let unstartable = self.unstartable.lock().expect("unstartable");
        if let Some(name) = services
            .iter()
            .find(|name| unstartable.iter().any(|service| service == *name))
        {
            return Err(format!("{name} does not start"));
        }
        self.mark_started(services);
        Ok(())
    }

    fn host_unit_outdated(&self, binary: crate::HostBinary) -> bool {
        self.outdated_units
            .lock()
            .expect("outdated")
            .contains(&binary)
    }

    fn enable_host_binary(&self, _binary: crate::HostBinary) -> Result<(), String> {
        if let Some(hook) = self.enable_hook.lock().expect("hook").as_ref() {
            hook();
        }
        Ok(())
    }

    fn restart_host_binary(&self, binary: crate::HostBinary) -> Result<(), String> {
        self.note(match binary {
            crate::HostBinary::LogReader => "restart-log-reader",
            crate::HostBinary::Archiver => "restart-archiver",
            crate::HostBinary::Restarter => "restart-restarter",
        });
        if self.binary_restart_failures.load(Ordering::SeqCst) > 0 {
            self.binary_restart_failures.fetch_sub(1, Ordering::SeqCst);
            return Err("restart failed".to_string());
        }
        self.outdated_units
            .lock()
            .expect("outdated")
            .retain(|outdated| *outdated != binary);
        Ok(())
    }
}

impl crate::install::CoreHealth for World {
    fn before_install(&self) -> HealthView {
        self.before.lock().expect("before").clone()
    }

    fn during_gate(&self, at_seconds: u64) -> HealthView {
        self.note("health");
        if let Some(hook) = self.during_hook.lock().expect("hook").as_ref() {
            hook(at_seconds);
        }
        if !self.core_runs() || self.runs_a_damaged_image() {
            return HealthView {
                answered: false,
                ..healthy()
            };
        }
        let during = self.during.lock().expect("during");
        during
            .iter()
            .rev()
            .find(|(at, _)| *at <= at_seconds)
            .map(|(_, view)| view.clone())
            .unwrap_or_else(healthy)
    }
}

impl crate::install::FreeSpace for World {
    fn report(&self) -> Result<SpaceReport, String> {
        self.note("space");
        Ok(SpaceReport {
            filesystem_total_bytes: self.total.load(Ordering::SeqCst),
            free_bytes: self.free.load(Ordering::SeqCst),
        })
    }
}

impl crate::install::Clock for World {
    fn now(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }

    fn wait_until(&self, deadline: u64) -> bool {
        if deadline > self.horizon.load(Ordering::SeqCst) {
            return false;
        }
        let step = self.clock_step.load(Ordering::SeqCst);
        self.now.store(deadline - 1 + step, Ordering::SeqCst);
        true
    }
}

pub(crate) fn healthy() -> HealthView {
    HealthView {
        answered: true,
        postgres_ok: true,
        mosquitto_ok: true,
        zigbee_online: true,
        matter_online: true,
        internet_reachable: true,
        convex_reachable: true,
        devices_online: true,
        log_reader_answers: true,
        commissioning: false,
    }
}

pub(crate) fn digest(n: u8) -> String {
    format!("sha256:{n:064x}")
}

pub(crate) fn release_signing_key() -> SigningKey {
    SigningKey::from_bytes(&[0x11; 32])
}

pub(crate) fn other_signing_key() -> SigningKey {
    SigningKey::from_bytes(&[0x22; 32])
}

pub(crate) fn next_signing_key() -> SigningKey {
    SigningKey::from_bytes(&[0x33; 32])
}

pub(crate) fn place_first_wrapper(home: &Path, key: &SigningKey) {
    let path = home.join(CURRENT_PIN);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, key.verifying_key().to_bytes()).unwrap();
}

pub(crate) fn encoded_pin(key: &SigningKey) -> String {
    BASE64.encode(key.verifying_key().to_bytes())
}

pub(crate) fn pinned_services(matter: u8) -> Vec<ServiceImage> {
    RELEASE_SERVICES
        .iter()
        .enumerate()
        .map(|(index, service)| {
            let n = if *service == "nemu-matter" {
                matter
            } else {
                (index + 1) as u8
            };
            ServiceImage {
                service: (*service).to_string(),
                image: format!("example/{service}"),
                digest: digest(n),
            }
        })
        .collect()
}

pub(crate) fn running_like_release(matter: u8) -> Vec<RunningService> {
    pinned_services(matter)
        .into_iter()
        .map(|service| {
            let mounted = if service.service == "mosquitto" {
                vec!["mosquitto/mosquitto.conf".to_string()]
            } else {
                Vec::new()
            };
            RunningService {
                service: service.service,
                digest: service.digest,
                mounted_stack_files: mounted,
                definition_hash: None,
            }
        })
        .collect()
}

pub(crate) fn zigbee_configuration() -> String {
    "\
homeassistant:
  enabled: false
mqtt:
  server: mqtt://old:1883
serial:
  port: /dev/ttyUSB0
  adapter: zstack
frontend:
  enabled: false
availability:
  enabled: false
devices:
  lamp:
friendly_name: Lamp
"
    .to_string()
}

pub(crate) fn release_manifest(
    services: Vec<ServiceImage>,
    migrate_serial: bool,
) -> ReleaseManifest {
    let mut migrations = vec![
        SettingMigration {
            key: "mqtt".to_string(),
            value: "server: mqtt://mosquitto:1883\n".to_string(),
        },
        SettingMigration {
            key: "availability".to_string(),
            value: "enabled: true\n".to_string(),
        },
    ];
    if migrate_serial {
        migrations.push(SettingMigration {
            key: "serial".to_string(),
            value: "port: /dev/ttyACM0\n".to_string(),
        });
    }
    let matter = services
        .iter()
        .find(|service| service.service == "nemu-matter")
        .expect("matter")
        .digest
        .clone();
    ReleaseManifest {
        platform_version: "0.4.10".to_string(),
        services,
        stack_files: vec![
            StackFile {
                path: "docker-compose.yml".to_string(),
                contents: format!(
                    "name: nemu\nservices:\n  nemu-matter:\n    image: example/nemu-matter@{matter}\n  postgres:\n    image: example/postgres@{postgres}\n",
                    postgres = digest(4),
                ),
            },
            StackFile {
                path: "mosquitto/mosquitto.conf".to_string(),
                contents: "listener 1883\nallow_anonymous false\n".to_string(),
            },
            StackFile {
                path: "fetch-matter-roots.sh".to_string(),
                contents: "#!/bin/sh\necho new-roots\n".to_string(),
            },
        ],
        migrations,
        updater: UpdaterBinaries {
            amd64: BASE64.encode(AMD64_UPDATER),
            arm64: BASE64.encode(ARM64_UPDATER),
        },
        next_pin: None,
        release_notes: None,
        hotfix: false,
    }
}

pub(crate) fn signed_with(manifest: &ReleaseManifest, key: &SigningKey) -> Vec<u8> {
    sign_manifest(manifest, key)
}

pub(crate) fn os_manifest(version: &str) -> OsManifest {
    let file = |name: &str| OsFile {
        url: format!("https://example.com/{name}"),
        sha256: "ab".repeat(32),
        size: 1,
    };
    OsManifest {
        channel: ReleaseChannel::Stable,
        issued_at: 1,
        os_version: OsVersion::parse(version).expect("OS version"),
        build: "next-build".to_string(),
        boards: [(
            "pi5".to_string(),
            OsBoardFiles {
                bundle: OsBundle {
                    file: file("bundle"),
                    slot_hash: format!("sha512-256:{}", "cd".repeat(32)),
                },
                image: file("image"),
            },
        )]
        .into(),
        min_platform_version: PlatformVersion::parse("0.2.0").expect("Platform version"),
        withdrawn: Vec::new(),
        release_notes: Some("- Kernel fixes".to_string()),
    }
}

pub(crate) fn signed_os(offer: &OsManifest, key: &SigningKey) -> Vec<u8> {
    let manifest = OsChannelManifest {
        offer: offer.clone(),
        served: vec![offer.os_version],
    };
    sign_os_manifest(&manifest, key)
}

pub(crate) fn seed_home(home: &Path) {
    fs::write(home.join("docker-compose.yml"), "services: {}\n").unwrap();
    fs::create_dir_all(home.join("mosquitto/data")).unwrap();
    fs::write(home.join("mosquitto/mosquitto.conf"), "listener 1883\n").unwrap();
    fs::write(home.join("mosquitto/data/mosquitto.db"), b"broker").unwrap();
    fs::write(
        home.join(".env"),
        "POSTGRES_PASSWORD=secret-value\nNEMU_ZIGBEE_DEVICE=/dev/ttyUSB0\n",
    )
    .unwrap();
    fs::write(
        home.join("docker-compose.override.yml"),
        "services:\n  zigbee2mqtt:\n    devices:\n      - \"/dev/ttyUSB0:/dev/ttyACM0\"\n",
    )
    .unwrap();
    fs::create_dir_all(home.join("zigbee2mqtt")).unwrap();
    fs::write(
        home.join("zigbee2mqtt/configuration.yaml"),
        zigbee_configuration(),
    )
    .unwrap();
    fs::write(
        home.join("zigbee2mqtt/coordinator_backup.json"),
        b"{\"network\":1}",
    )
    .unwrap();
    fs::write(home.join("zigbee2mqtt/database.db"), b"zigbee-db").unwrap();
    fs::create_dir_all(home.join("identity")).unwrap();
    fs::write(home.join("identity/controller-id"), b"controller-1").unwrap();
    fs::write(home.join("identity/keypair"), b"private-key").unwrap();
    fs::create_dir_all(home.join("volumes/postgres")).unwrap();
    fs::write(home.join("volumes/postgres/PG_VERSION"), b"16\n").unwrap();
    fs::create_dir_all(home.join("volumes/matter")).unwrap();
    fs::write(home.join("volumes/matter/fabric"), b"matter-fabric").unwrap();
    fs::create_dir_all(home.join("history")).unwrap();
    fs::write(home.join("history/energy.json"), b"history-kept").unwrap();
    fs::write(home.join("fetch-matter-roots.sh"), "#!/bin/sh\necho old\n").unwrap();
    fs::create_dir_all(home.join(BINARY_DIR)).unwrap();
    fs::write(home.join(GENERATION_FILE), "1\n").unwrap();
    fs::write(home.join(BINARY_DIR).join("1"), PREVIOUS_UPDATER).unwrap();
    fs::create_dir_all(installed_release_path(home).parent().unwrap()).unwrap();
    fs::write(
        installed_release_path(home),
        r#"{"channel":"stable","platformVersion":"0.4.9","hourlyCheckSeconds":7200}"#,
    )
    .unwrap();
}

pub(crate) fn host_for(bytes: Vec<u8>) -> FakeHost {
    FakeHost {
        manifests: vec![(ReleaseChannel::Stable, bytes)],
    }
}

pub(crate) fn run_install(home: &Path, world: &World, host: &FakeHost) -> Result<(), InstallError> {
    run_install_with(home, world, host, &release_signing_key())
}

pub(crate) fn run_install_with(
    home: &Path,
    world: &World,
    host: &FakeHost,
    key: &SigningKey,
) -> Result<(), InstallError> {
    run_install_confirming(home, world, host, key, None)
}

pub(crate) fn run_install_confirming(
    home: &Path,
    world: &World,
    host: &FakeHost,
    key: &SigningKey,
    confirmed: Option<&str>,
) -> Result<(), InstallError> {
    let public = key.verifying_key();
    install(
        home,
        &InstallEnv {
            manifests: host,
            release_key: Some(&public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
            os: None,
        },
        confirmed,
    )
}

pub(crate) fn run_hourly(
    home: &Path,
    world: &World,
    host: &FakeHost,
) -> Result<bool, InstallError> {
    let key = release_signing_key();
    let public = key.verifying_key();
    hourly_check(
        home,
        &InstallEnv {
            manifests: host,
            release_key: Some(&public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
            os: None,
        },
    )
}

pub(crate) fn install_missing(
    home: &Path,
    world: &World,
    host: &FakeHost,
) -> Result<(), InstallError> {
    let key = release_signing_key();
    let public = key.verifying_key();
    install_missing_host_binaries(
        home,
        &InstallEnv {
            manifests: host,
            release_key: Some(&public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
            os: None,
        },
    )
}

pub(crate) fn renew_units(home: &Path, world: &World, host: &FakeHost) -> Result<(), InstallError> {
    let key = release_signing_key();
    let public = key.verifying_key();
    crate::install::renew_host_units(
        home,
        &InstallEnv {
            manifests: host,
            release_key: Some(&public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
            os: None,
        },
    )
}

pub(crate) fn read_stored(home: &Path) -> crate::StoredRelease {
    serde_json::from_slice(&fs::read(installed_release_path(home)).unwrap()).unwrap()
}

pub(crate) fn generation(home: &Path) -> String {
    fs::read_to_string(home.join(GENERATION_FILE))
        .unwrap()
        .trim()
        .to_string()
}
pub(crate) fn run_rollback(
    home: &Path,
    world: &World,
    host: &FakeHost,
) -> Result<(), crate::rollback::RollbackError> {
    let key = release_signing_key();
    let public = key.verifying_key();
    crate::rollback::rollback(
        home,
        &InstallEnv {
            manifests: host,
            release_key: Some(&public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
            os: None,
        },
    )
}

type FetchHook = Box<dyn Fn() + Send + Sync>;

pub(crate) struct FakeOs {
    pub(crate) identity_file: PathBuf,
    pub(crate) support_access_file: PathBuf,
    pub(crate) served: Mutex<Result<Option<Vec<u8>>, ManifestHostError>>,
    pub(crate) on_fetch: Mutex<Option<FetchHook>>,
    pub(crate) slots: FakeSlots,
    pub(crate) bundle: Mutex<Result<Vec<u8>, String>>,
    pub(crate) boots: AtomicU64,
    pub(crate) uptime_secs: AtomicU64,
    pub(crate) restart_hangs: AtomicBool,
    world: Arc<World>,
}

impl FakeOs {
    pub(crate) fn new(home: &Path, world: &Arc<World>) -> Self {
        let slots = FakeSlots::new();
        let noted = Arc::clone(world);
        slots.on_call(move |call| noted.note(&format!("slots {call}")));
        Self {
            identity_file: home.join("nemu-os-release.json"),
            support_access_file: home.join("nemu-os-support-access"),
            served: Mutex::new(Ok(None)),
            on_fetch: Mutex::new(None),
            slots,
            bundle: Mutex::new(Err("no bundle is served".to_string())),
            boots: AtomicU64::new(1),
            uptime_secs: AtomicU64::new(90_000),
            restart_hangs: AtomicBool::new(false),
            world: Arc::clone(world),
        }
    }

    pub(crate) fn host(&self) -> OsHost<'_> {
        OsHost {
            identity_file: &self.identity_file,
            support_access_file: &self.support_access_file,
            manifests: self,
        }
    }

    fn env(&self) -> OsUpdateEnv<'_> {
        OsUpdateEnv {
            host: self.host(),
            slots: &self.slots,
            downloads: self,
            boot: self,
        }
    }
}

const TRIAL_GUARD_SECS: u64 = 600;

impl Boot for FakeOs {
    fn id(&self) -> Result<String, String> {
        Ok(format!("boot-{}", self.boots.load(Ordering::SeqCst)))
    }

    fn uptime(&self) -> Duration {
        Duration::from_secs(self.uptime_secs.load(Ordering::SeqCst))
    }

    fn sleep(&self, duration: Duration) {
        let (active, default) = self.slots.active_and_default();
        let slept = duration.as_secs();
        let uptime = self.uptime_secs.fetch_add(slept, Ordering::SeqCst) + slept;
        self.world.now.fetch_add(slept, Ordering::SeqCst);
        self.world.note("sleep");
        let goes_down = self.slots.is_restarting() && !self.restart_hangs.load(Ordering::SeqCst);
        if goes_down || (active != default && uptime >= TRIAL_GUARD_SECS) {
            resume_unwind(Box::new(Killed));
        }
    }
}

impl ManifestHost for FakeOs {
    fn fetch(&self, _channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        if let Some(hook) = self.on_fetch.lock().expect("hook").as_ref() {
            hook();
        }
        self.served.lock().expect("served").clone()
    }
}

impl Downloads for FakeOs {
    fn open(&self, url: &str) -> Result<Box<dyn Read>, String> {
        self.world.note(&format!("download {url}"));
        let bundle = self.bundle.lock().expect("bundle").clone()?;
        let (first, second) = bundle.split_at(bundle.len() / 2);
        let halfway = Halfway(Arc::clone(&self.world));
        Ok(Box::new(
            Cursor::new(first.to_vec())
                .chain(halfway)
                .chain(Cursor::new(second.to_vec())),
        ))
    }
}

struct Halfway(Arc<World>);

impl Read for Halfway {
    fn read(&mut self, _buffer: &mut [u8]) -> std::io::Result<usize> {
        self.0.note("downloaded half");
        Ok(0)
    }
}

#[derive(Clone)]
pub(crate) struct FakeDaemon {
    pub(crate) home: PathBuf,
    pub(crate) world: Arc<World>,
    pub(crate) host: Arc<FakeHost>,
    pub(crate) os: Option<Arc<FakeOs>>,
}

impl FakeDaemon {
    pub(crate) fn new(home: &Path, world: Arc<World>, host: FakeHost) -> Self {
        Self {
            home: home.to_path_buf(),
            world,
            host: Arc::new(host),
            os: None,
        }
    }

    pub(crate) fn reader(home: &Path) -> Self {
        Self::new(
            home,
            Arc::new(World::new(home)),
            FakeHost {
                manifests: Vec::new(),
            },
        )
    }

    pub(crate) fn with_env<T>(&self, run: impl FnOnce(&InstallEnv<'_>) -> T) -> T {
        let key = release_signing_key().verifying_key();
        run(&InstallEnv {
            manifests: self.host.as_ref(),
            release_key: Some(&key),
            runtime: self.world.as_ref(),
            health: self.world.as_ref(),
            space: self.world.as_ref(),
            clock: self.world.as_ref(),
            arch: UpdaterArch::Amd64,
            os: self.os.as_ref().map(|os| os.env()),
        })
    }

    fn trusted_now(&self) -> Option<chrono::DateTime<chrono::Utc>> {
        crate::update_window::trusted_now(self.world.as_ref(), self.world.as_ref())
    }

    pub(crate) fn hourly(&self) {
        let _ = self.with_env(|env| hourly_check(&self.home, env));
    }
}

impl crate::UpdaterOps for FakeDaemon {
    fn status(&self) -> Result<crate::ReleaseStatus, String> {
        let key = release_signing_key().verifying_key();
        match &self.os {
            Some(os) => crate::os_release::status(
                &self.home,
                self.host.as_ref(),
                &os.host(),
                Some(&key),
                UpdaterArch::Amd64,
                self.trusted_now(),
            ),
            None => crate::status(
                &self.home,
                self.host.as_ref(),
                Some(&key),
                UpdaterArch::Amd64,
            ),
        }
        .map_err(|error| error.to_string())
    }

    fn local_status(&self) -> Result<crate::ReleaseStatus, String> {
        match &self.os {
            Some(os) => crate::os_release::local_status(
                &self.home,
                &os.identity_file,
                &os.support_access_file,
                self.trusted_now(),
            ),
            None => crate::local_status(&self.home),
        }
        .map_err(|error| error.to_string())
    }

    fn maintenance_mode(&self) -> bool {
        crate::maintenance_mode(&self.home)
    }

    fn start_install(&self, platform_version: Option<&str>) -> Result<(), String> {
        let _ = self.with_env(|env| install(&self.home, env, platform_version));
        Ok(())
    }

    fn start_rollback(&self) -> Result<(), String> {
        let _ = self.with_env(|env| crate::rollback::rollback(&self.home, env));
        Ok(())
    }

    fn start_os_release_install(&self) -> Result<(), crate::OsInstallRefusal> {
        let accepted = self.with_env(|env| crate::os_trial::accept_now(&self.home, env))?;
        if let crate::os_trial::InstallNow::Start(accepted) = accepted {
            let _ = self.with_env(|env| accepted.install(&self.home, env));
        }
        Ok(())
    }

    fn set_update_window(&self, window: &crate::UpdateWindow) -> Result<(), String> {
        window.store(&self.home)
    }

    fn switch_channel(&self, channel: ReleaseChannel) -> Result<crate::SwitchOutcome, String> {
        let switched = self
            .with_env(|env| crate::switch_channel(&self.home, channel, env))
            .map_err(|error| error.to_string())?;
        Ok(crate::SwitchOutcome {
            channel: switched.channel,
            installed: switched.installed,
        })
    }

    fn open_link(&self, _client: &str, _offer: &str) -> Result<crate::LinkAnswer, String> {
        Err("the fake host has no Updater link endpoint".to_string())
    }

    fn clock_sync(&self) -> crate::ClockSync {
        crate::ClockSyncSource::clock_sync(self.world.as_ref())
    }

    fn zigbee_coordinator(&self) -> Option<crate::ZigbeeCoordinator> {
        crate::zigbee_coordinator(&self.home, &self.home.join("dev/serial/by-id"))
    }

    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String> {
        self.with_env(|env| crate::canary_convex_site_url_of(channel, env))
            .map_err(|error| error.to_string())
    }
}
