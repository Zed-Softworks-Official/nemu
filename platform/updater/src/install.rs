use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::VerifyingKey;

use crate::HostBinary;
use crate::files::{self, failed};
use crate::manifest::{ManifestHost, ReleaseManifest, ServiceImage, SettingMigration};
use crate::os_trial;
use crate::os_update::{self, OsUpdateEnv};
use crate::update::{self, Meter, RollbackReason, UpdateStep};
use crate::{
    ReleaseChannel, StatusError, StoredRelease, read_stored_release, release_is_eligible,
    write_stored_release,
};

pub(crate) const MAINTENANCE_FILE: &str = "updater/maintenance";
pub(crate) const SNAPSHOT_DIR: &str = "updater/rollback-snapshot";
const UNFLUSHED_IMAGES_FILE: &str = "updater/unflushed-images";
pub(crate) const GENERATION_FILE: &str = "updater/wrapper-generation";
pub(crate) const BINARY_DIR: &str = "updater/bin";
#[cfg(test)]
pub(crate) const LOG_READER_BINARY: &str = HostBinary::LogReader.path();
pub(crate) const HOURLY_CHECK_DEFAULT_SECS: u64 = 60 * 60;
pub(crate) const HEALTH_GATE_SECS: u64 = 60;
const HEALTH_GATE_LIMIT_SECS: u64 = 600;
const GIB: u64 = 1024 * 1024 * 1024;
pub(crate) const UPDATE_HEADROOM_BYTES: u64 = GIB;
const ROOM_TO_KEEP_ROLLBACK_IMAGES_BYTES: u64 = 4 * GIB;

pub(crate) const STACK_FILES: [&str; 2] = ["docker-compose.yml", "mosquitto/mosquitto.conf"];
pub(crate) const MATTER_TRUST_ROOT_SCRIPT: &str = "fetch-matter-roots.sh";
const MIGRATION_KEYS: [&str; 4] = ["mqtt", "homeassistant", "frontend", "availability"];
pub(crate) const ZIGBEE_CONFIGURATION: &str = "zigbee2mqtt/configuration.yaml";

pub(crate) const SNAPSHOT_TREES: &[(&str, &str)] = &[
    ("volumes/postgres", "postgres"),
    ("identity", "identity"),
    ("zigbee2mqtt", "adapters/zigbee2mqtt"),
    ("volumes/matter", "adapters/matter"),
    ("mosquitto/data", "adapters/mosquitto"),
];

pub(crate) const DATA_SERVICES: [&str; 5] = [
    "postgres",
    "mosquitto",
    "zigbee2mqtt",
    "nemu-matter",
    "nemu-core",
];

pub fn maintenance_mode(controller_dir: &Path) -> bool {
    controller_dir.join(MAINTENANCE_FILE).is_file()
}

pub(crate) fn snapshot_kept(controller_dir: &Path) -> bool {
    controller_dir.join(SNAPSHOT_DIR).is_dir()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdaterArch {
    Amd64,
    Arm64,
}

impl UpdaterArch {
    pub fn from_host() -> Self {
        if std::env::consts::ARCH == "aarch64" {
            Self::Arm64
        } else {
            Self::Amd64
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningService {
    pub service: String,
    pub digest: String,
    pub mounted_stack_files: Vec<String>,
    pub definition_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceContainer {
    pub devices: Vec<(PathBuf, PathBuf)>,
    pub started_at_nanos: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthView {
    pub answered: bool,
    pub postgres_ok: bool,
    pub mosquitto_ok: bool,
    pub zigbee_online: bool,
    pub matter_online: bool,
    pub internet_reachable: bool,
    pub convex_reachable: bool,
    pub devices_online: bool,
    pub log_reader_answers: bool,
    pub commissioning: bool,
}

impl HealthView {
    pub fn core_healthy(&self) -> bool {
        self.answered && self.postgres_ok && self.mosquitto_ok
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpaceReport {
    pub filesystem_total_bytes: u64,
    pub free_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImagePull {
    Never,
    Missing,
}

pub trait ContainerRuntime {
    fn services(&self) -> Result<Vec<RunningService>, String>;
    fn container(&self, service: &str) -> Result<Option<ServiceContainer>, String>;
    fn quiesce(&self) -> Result<(), String>;
    fn resume(&self) -> Result<(), String>;
    fn pull(&self, reference: &str) -> Result<(), String>;
    fn remove_images_except(&self, repository: &str, keep: &[&str]) -> Result<Vec<String>, String>;
    fn recreate(&self, service: &str, digest: &str, pull: ImagePull) -> Result<(), String>;
    fn definition_hashes(&self) -> Result<Vec<(String, String)>, String>;
    fn rerun_matter_trust_roots(&self, script: &Path) -> Result<(), String>;
    fn host_unit_outdated(&self, binary: HostBinary) -> bool;
    fn enable_host_binary(&self, binary: HostBinary) -> Result<(), String>;
    fn restart_host_binary(&self, binary: HostBinary) -> Result<(), String>;
    fn pause(&self, service: &str) -> Result<(), String>;
    fn unpause(&self, service: &str) -> Result<(), String>;
    fn running(&self) -> Result<Vec<String>, String>;
    fn host_binary_runs(&self, binary: HostBinary) -> bool;
    fn stop(&self, services: &[&str]) -> Result<(), String>;
    fn start(&self, services: &[&str]) -> Result<(), String>;
}

pub trait CoreHealth {
    fn before_install(&self) -> HealthView;
    fn during_gate(&self, at_seconds: u64) -> HealthView;
}

pub trait FreeSpace {
    fn report(&self) -> Result<SpaceReport, String>;
}

pub trait Clock {
    fn now(&self) -> u64;
    fn wait_until(&self, deadline: u64) -> bool;
}

pub struct InstallEnv<'a> {
    pub manifests: &'a dyn ManifestHost,
    pub release_key: Option<&'a VerifyingKey>,
    pub runtime: &'a dyn ContainerRuntime,
    pub health: &'a dyn CoreHealth,
    pub space: &'a dyn FreeSpace,
    pub clock: &'a dyn Clock,
    pub arch: UpdaterArch,
    pub os: Option<OsUpdateEnv<'a>>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum InstallError {
    #[error("the installed Platform version is not stored")]
    PlatformVersionMissing,
    #[error("no newer Release is available")]
    NotEligible,
    #[error("the channel no longer serves the confirmed Release")]
    ReleaseChanged,
    #[error("the release manifest was rejected")]
    Rejected,
    #[error("a migration names a setting the Release cannot change")]
    MigrationRefused,
    #[error("free space is below the rollback snapshot size plus update headroom")]
    InsufficientSpace,
    #[error("the home is already in maintenance")]
    InMaintenance,
    #[error("a Release image could not be downloaded: {0}")]
    PullFailed(String),
    #[error("the snapshot could not be taken: {0}")]
    SnapshotFailed(String),
    #[error("the health gate did not pass")]
    HealthGate,
    #[error("{0}")]
    Unavailable(String),
}

pub fn install(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    confirmed: Option<&str>,
) -> Result<(), InstallError> {
    let _host = crate::HostLock::acquire(controller_dir, crate::HostJob::Update)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?;
    if maintenance_mode(controller_dir) {
        return Err(InstallError::InMaintenance);
    }
    let manifest = verified_newer_manifest(controller_dir, env)?;
    if confirmed.is_some_and(|version| version != manifest.platform_version) {
        return Err(InstallError::ReleaseChanged);
    }
    if manifest
        .migrations
        .iter()
        .any(|migration| !MIGRATION_KEYS.contains(&migration.key.as_str()))
    {
        return Err(InstallError::MigrationRefused);
    }
    let binary = decode_binary(&manifest, env.arch)?;
    let host_binaries = decode_host_binaries(&manifest, env.arch)?;
    let next_pin = decode_next_pin(&manifest)?;
    let running = env.runtime.services().map_err(InstallError::Unavailable)?;
    let unflushed_images = unflushed_images(controller_dir);
    let rollback_images: Vec<String> = crate::rollback::snapshot_digests(controller_dir)
        .into_iter()
        .filter(|digest| !unflushed_images.iter().flatten().any(|cut| cut == digest))
        .collect();
    let snapshot_bytes = snapshot_size(controller_dir);
    let kept_snapshot_bytes = tree_size(&controller_dir.join(SNAPSHOT_DIR));
    let free_bytes = || {
        let space = env.space.report().map_err(InstallError::Unavailable)?;
        Ok(space.free_bytes)
    };
    let has_room_for = |free: u64, headroom: u64| {
        free.saturating_add(kept_snapshot_bytes) >= snapshot_bytes.saturating_add(headroom)
    };
    remove_superseded_images(controller_dir, &manifest, &running, &rollback_images, env);
    let free = free_bytes()?;
    if free < ROOM_TO_KEEP_ROLLBACK_IMAGES_BYTES
        || !has_room_for(free, ROOM_TO_KEEP_ROLLBACK_IMAGES_BYTES)
    {
        remove_superseded_images(controller_dir, &manifest, &running, &[], env);
        if !has_room_for(free_bytes()?, UPDATE_HEADROOM_BYTES) {
            return Err(InstallError::InsufficientSpace);
        }
    }

    download_changed_images(
        controller_dir,
        &manifest,
        &running,
        &rollback_images,
        unflushed_images,
        env,
    )?;

    let before = env.health.before_install();
    let core_was_up = before.answered;
    let zigbee_required = core_was_up && before.zigbee_online;
    let matter_required = core_was_up && before.matter_online;
    let changed_stacks = changed_stack_files(controller_dir, &manifest);
    let previous = read_stored_release(controller_dir)
        .ok()
        .flatten()
        .and_then(|stored| stored.platform_version);

    let begun = update::begin_install(
        controller_dir,
        &manifest.platform_version,
        previous,
        env.clock.now(),
        snapshot_bytes,
    )
    .and_then(|preparing| set_maintenance_flag(controller_dir, true).map(|()| preparing));
    let mut preparing = match begun {
        Ok(preparing) => preparing,
        Err(error) => {
            let _ = update::close(controller_dir);
            return Err(InstallError::Unavailable(error));
        }
    };
    let abandon = |error: InstallError| {
        let _ = env.runtime.resume();
        update::abandoned(controller_dir, Some(RollbackReason::SnapshotFailed));
        update::close(controller_dir).map_err(InstallError::Unavailable)?;
        mark_hourly_check(controller_dir, env.clock.now())?;
        Err(error)
    };
    if let Err(error) = env.runtime.quiesce() {
        return abandon(InstallError::Unavailable(error));
    }
    if let Err(error) = write_snapshot(
        controller_dir,
        &running,
        zigbee_required,
        matter_required,
        &mut preparing,
    ) {
        let _ = clear_snapshot(controller_dir);
        return abandon(InstallError::SnapshotFailed(error));
    }
    preparing.complete();
    let restore = |reason: RollbackReason, error: InstallError| {
        match crate::rollback::restore_after_failed_install(controller_dir, env, reason) {
            Ok(()) => mark_hourly_check(controller_dir, env.clock.now())?,
            Err(rollback) => eprintln!("updater: rollback failed: {rollback}"),
        }
        Err(error)
    };
    let resumed = env.runtime.resume();
    files::sync();
    if let Err(error) = update::start_installing(controller_dir) {
        let _ = clear_snapshot(controller_dir);
        return abandon(InstallError::Unavailable(error));
    }
    if let Err(error) = resumed {
        return restore(
            RollbackReason::RecreateFailed,
            InstallError::Unavailable(error),
        );
    }
    if let Err(error) = apply_release(
        controller_dir,
        &manifest,
        &host_binaries,
        before.log_reader_answers,
        &running,
        &changed_stacks,
        env,
    ) {
        return restore(RollbackReason::RecreateFailed, error);
    }
    let gate = GateRequirements {
        zigbee: zigbee_required,
        matter: matter_required,
        log_reader: host_binaries
            .iter()
            .any(|(binary, _)| *binary == HostBinary::LogReader),
    };
    if let Err(error) = wait_for_health(controller_dir, env, gate) {
        return restore(RollbackReason::HealthCheckFailed, error);
    }
    if let Err(error) = commit(controller_dir, &manifest, &binary, next_pin, env.arch) {
        return restore(RollbackReason::CommitFailed, error);
    }
    files::sync();
    update::installed(controller_dir, &manifest.platform_version);
    update::close(controller_dir).map_err(InstallError::Unavailable)
}

fn remove_superseded_images(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
    running: &[RunningService],
    rollback_images: &[String],
    env: &InstallEnv<'_>,
) {
    let keep: Vec<&str> = running
        .iter()
        .map(|service| service.digest.as_str())
        .chain(rollback_images.iter().map(String::as_str))
        .chain(
            manifest
                .services
                .iter()
                .map(|service| service.digest.as_str()),
        )
        .collect();
    let stored = read_stored_release(controller_dir)
        .ok()
        .flatten()
        .map(|stored| stored.services)
        .unwrap_or_default();
    let mut repositories: Vec<&str> = Vec::new();
    for service in manifest.services.iter().chain(stored.iter()) {
        if !repositories.contains(&service.image.as_str()) {
            repositories.push(&service.image);
        }
    }
    for repository in repositories {
        let _ = env.runtime.remove_images_except(repository, &keep);
    }
}

fn unflushed_images(controller_dir: &Path) -> Option<Vec<String>> {
    let mark = controller_dir.join(UNFLUSHED_IMAGES_FILE);
    mark.is_file().then(|| {
        std::fs::read_to_string(&mark)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    })
}

fn download_changed_images(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
    running: &[RunningService],
    rollback_images: &[String],
    unflushed_images: Option<Vec<String>>,
    env: &InstallEnv<'_>,
) -> Result<(), InstallError> {
    let changed: Vec<&ServiceImage> = manifest
        .services
        .iter()
        .filter(|service| {
            !running.iter().any(|running| {
                running.service == service.service && running.digest == service.digest
            })
        })
        .collect();
    let unflushed = controller_dir.join(UNFLUSHED_IMAGES_FILE);
    let repairing = unflushed_images.is_some();
    let mut marked = unflushed_images.unwrap_or_default();
    marked.extend(changed.iter().map(|service| service.digest.clone()));
    marked.sort();
    marked.dedup();
    files::write(&unflushed, marked.join("\n").as_bytes()).map_err(InstallError::Unavailable)?;
    let repaired = if repairing {
        let left = remove_damaged_images(manifest, &changed, running, rollback_images, env)?;
        !left.iter().any(|digest| marked.contains(digest))
    } else {
        true
    };
    let pulled = pull_images(&changed, env);
    files::sync();
    if repaired {
        std::fs::remove_file(&unflushed)
            .map_err(failed("remove", &unflushed))
            .map_err(InstallError::Unavailable)?;
    }
    pulled
}

fn remove_damaged_images(
    manifest: &ReleaseManifest,
    changed: &[&ServiceImage],
    running: &[RunningService],
    rollback_images: &[String],
    env: &InstallEnv<'_>,
) -> Result<Vec<String>, InstallError> {
    pull_images(changed, env)?;
    let already_flushed = rollback_images
        .iter()
        .map(String::as_str)
        .filter(|digest| !changed.iter().any(|service| service.digest == *digest));
    let keep: Vec<&str> = running
        .iter()
        .map(|service| service.digest.as_str())
        .chain(already_flushed)
        .collect();
    let mut left = Vec::new();
    for service in &manifest.services {
        left.extend(
            env.runtime
                .remove_images_except(&service.image, &keep)
                .map_err(InstallError::Unavailable)?,
        );
    }
    Ok(left)
}

fn pull_images(images: &[&ServiceImage], env: &InstallEnv<'_>) -> Result<(), InstallError> {
    for service in images {
        env.runtime
            .pull(&format!("{}@{}", service.image, service.digest))
            .map_err(InstallError::PullFailed)?;
    }
    Ok(())
}

fn commit(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
    binary: &[u8],
    next_pin: Option<VerifyingKey>,
    arch: UpdaterArch,
) -> Result<(), InstallError> {
    commit_binary(controller_dir, binary)?;
    if let Some(next_pin) = next_pin {
        crate::wrapper::commit_pin(controller_dir, &next_pin).map_err(InstallError::Unavailable)?;
    }
    record_installed(controller_dir, manifest, arch)
}

pub(crate) fn install_missing_host_binaries(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<(), InstallError> {
    let missing = || {
        HostBinary::ALL
            .into_iter()
            .filter(|binary| !controller_dir.join(binary.path()).is_file())
    };
    if missing().next().is_none() {
        return Ok(());
    }
    let _host = crate::HostLock::acquire(controller_dir, crate::HostJob::Update)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?;
    if maintenance_mode(controller_dir) {
        return Ok(());
    }
    let stored = read_stored_release(controller_dir)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?
        .unwrap_or_default();
    let channel = stored.channel.unwrap_or(ReleaseChannel::Stable);
    let manifest = match channel_manifest(controller_dir, env, channel) {
        Ok(manifest) => manifest,
        Err(InstallError::NotEligible) => return Ok(()),
        Err(error) => return Err(error),
    };
    if stored.platform_version.as_deref() != Some(manifest.platform_version.as_str()) {
        return Ok(());
    }
    for binary in missing() {
        let Some(bytes) = binary
            .decode(&manifest, env.arch)
            .map_err(|_| InstallError::Rejected)?
        else {
            continue;
        };
        let started = env
            .runtime
            .enable_host_binary(binary)
            .and_then(|()| binary.place(controller_dir, &bytes))
            .and_then(|_| env.runtime.restart_host_binary(binary));
        if let Err(error) = started {
            let _ = std::fs::remove_file(controller_dir.join(binary.path()));
            return Err(InstallError::Unavailable(error));
        }
    }
    Ok(())
}

pub(crate) fn renew_host_units(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<(), InstallError> {
    let outdated = || {
        HostBinary::ALL.into_iter().filter(|binary| {
            controller_dir.join(binary.path()).is_file() && env.runtime.host_unit_outdated(*binary)
        })
    };
    if outdated().next().is_none() {
        return Ok(());
    }
    let _host = crate::HostLock::acquire(controller_dir, crate::HostJob::Update)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?;
    if maintenance_mode(controller_dir) {
        return Ok(());
    }
    for binary in outdated() {
        env.runtime
            .restart_host_binary(binary)
            .map_err(InstallError::Unavailable)?;
    }
    Ok(())
}

pub fn hourly_check(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<bool, InstallError> {
    os_trial::resume(controller_dir, env)
        .map_err(|error| InstallError::Unavailable(format!("OS update: {error}")))?;
    os_update::recover(controller_dir, env);
    let recovered = crate::rollback::recover(controller_dir, env)
        .map_err(|error| InstallError::Unavailable(format!("rollback failed: {error}")))?;
    if recovered {
        eprintln!("updater: finished an Update that was cut off");
        mark_hourly_check(controller_dir, env.clock.now())?;
        return Ok(false);
    }
    if maintenance_mode(controller_dir) {
        return Ok(false);
    }
    let stored = read_stored_release(controller_dir)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?
        .unwrap_or_default();
    let interval = stored
        .hourly_check_seconds
        .unwrap_or(HOURLY_CHECK_DEFAULT_SECS);
    let now = env.clock.now();
    let due = match stored.last_hourly_check {
        Some(last) => now.saturating_sub(last) >= interval,
        None => true,
    };
    if !due {
        return Ok(false);
    }
    match install(controller_dir, env, None) {
        Ok(()) => {
            mark_hourly_check(controller_dir, now)?;
            Ok(true)
        }
        Err(InstallError::NotEligible) => {
            mark_hourly_check(controller_dir, now)?;
            install_missing_host_binaries(controller_dir, env)?;
            os_update::prepare(controller_dir, env);
            Ok(false)
        }
        Err(error @ (InstallError::InsufficientSpace | InstallError::PullFailed(_))) => {
            mark_hourly_check(controller_dir, now)?;
            Err(error)
        }
        Err(InstallError::HealthGate) => Ok(false),
        Err(error) => Err(error),
    }
}

fn verified_newer_manifest(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<ReleaseManifest, InstallError> {
    let stored = read_stored_release(controller_dir).map_err(|error| match error {
        StatusError::PlatformVersionMissing => InstallError::PlatformVersionMissing,
        other => InstallError::Unavailable(other.to_string()),
    })?;
    let stored = stored.unwrap_or_default();
    let channel = stored.channel.unwrap_or(ReleaseChannel::Stable);
    if stored
        .platform_version
        .as_deref()
        .is_none_or(|version| version.trim().is_empty())
    {
        return Err(InstallError::PlatformVersionMissing);
    }
    let manifest = channel_manifest(controller_dir, env, channel)?;
    remember_canary_convex(controller_dir, &stored, channel, &manifest)?;
    if !release_is_eligible(controller_dir, &stored, &manifest, env.arch) {
        return Err(InstallError::NotEligible);
    }
    Ok(manifest)
}

fn channel_manifest(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    channel: ReleaseChannel,
) -> Result<ReleaseManifest, InstallError> {
    let release_key = crate::wrapper::load_pin(controller_dir).or(env.release_key.copied());
    let Some(release_key) = release_key else {
        return Err(InstallError::NotEligible);
    };
    let Some(bytes) = env
        .manifests
        .fetch(channel)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?
    else {
        return Err(InstallError::NotEligible);
    };
    crate::manifest::verify_manifest(&bytes, &release_key).map_err(|_| InstallError::Rejected)
}

fn remember_canary_convex(
    controller_dir: &Path,
    stored: &StoredRelease,
    channel: ReleaseChannel,
    manifest: &ReleaseManifest,
) -> Result<(), InstallError> {
    let url = crate::canary_convex_on(channel, manifest);
    if stored.canary_convex_site_url == url {
        return Ok(());
    }
    let stored = StoredRelease {
        canary_convex_site_url: url,
        ..stored.clone()
    };
    write_stored_release(controller_dir, &stored)
        .map_err(|error| InstallError::Unavailable(error.to_string()))
}

fn decode_next_pin(manifest: &ReleaseManifest) -> Result<Option<VerifyingKey>, InstallError> {
    match &manifest.next_pin {
        None => Ok(None),
        Some(pin) => crate::manifest::parse_next_pin(pin)
            .map(Some)
            .map_err(|_| InstallError::Rejected),
    }
}

pub(crate) fn decode_binary(
    manifest: &ReleaseManifest,
    arch: UpdaterArch,
) -> Result<Vec<u8>, InstallError> {
    let encoded = match arch {
        UpdaterArch::Amd64 => &manifest.updater.amd64,
        UpdaterArch::Arm64 => &manifest.updater.arm64,
    };
    BASE64
        .decode(encoded.trim())
        .map_err(|_| InstallError::Rejected)
}

fn decode_host_binaries(
    manifest: &ReleaseManifest,
    arch: UpdaterArch,
) -> Result<Vec<(HostBinary, Vec<u8>)>, InstallError> {
    let mut carried = Vec::new();
    for binary in HostBinary::ALL {
        if let Some(bytes) = binary
            .decode(manifest, arch)
            .map_err(|_| InstallError::Rejected)?
        {
            carried.push((binary, bytes));
        }
    }
    Ok(carried)
}

fn apply_release(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
    host_binaries: &[(HostBinary, Vec<u8>)],
    log_reader_answered: bool,
    running: &[RunningService],
    changed_stacks: &[String],
    env: &InstallEnv<'_>,
) -> Result<(), InstallError> {
    write_stack_files(controller_dir, manifest)?;
    migrate_zigbee(controller_dir, manifest)?;
    let defined = env
        .runtime
        .definition_hashes()
        .map_err(InstallError::Unavailable)?;
    let changed: Vec<_> = manifest
        .services
        .iter()
        .filter(|service| service_changed(service, running, changed_stacks, &defined))
        .collect();
    let mut installing =
        update::enter(controller_dir, UpdateStep::Installing, changed.len() as u64);
    for service in changed {
        env.runtime
            .recreate(&service.service, &service.digest, ImagePull::Never)
            .map_err(InstallError::Unavailable)?;
        installing.add(1);
    }
    if changed_stacks
        .iter()
        .any(|path| path == MATTER_TRUST_ROOT_SCRIPT)
    {
        env.runtime
            .rerun_matter_trust_roots(&controller_dir.join(MATTER_TRUST_ROOT_SCRIPT))
            .map_err(InstallError::Unavailable)?;
    }
    for (binary, bytes) in host_binaries {
        let replaced = binary
            .place(controller_dir, bytes)
            .map_err(InstallError::Unavailable)?;
        let silent = *binary == HostBinary::LogReader && !log_reader_answered;
        if replaced || silent || env.runtime.host_unit_outdated(*binary) {
            env.runtime
                .restart_host_binary(*binary)
                .map_err(InstallError::Unavailable)?;
        }
    }
    Ok(())
}

fn service_changed(
    service: &ServiceImage,
    running: &[RunningService],
    changed_stacks: &[String],
    defined: &[(String, String)],
) -> bool {
    let current = running.iter().find(|item| item.service == service.service);
    let digest_changed = current
        .map(|item| item.digest != service.digest)
        .unwrap_or(true);
    let mount_changed = current
        .map(|item| {
            item.mounted_stack_files
                .iter()
                .any(|path| changed_stacks.iter().any(|changed| changed == path))
        })
        .unwrap_or(false);
    let definition_changed = current
        .and_then(|item| item.definition_hash.as_deref())
        .is_some_and(|created_from| {
            defined
                .iter()
                .any(|(name, hash)| name == &service.service && hash.as_str() != created_from)
        });
    digest_changed || mount_changed || definition_changed
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct GateRequirements {
    pub zigbee: bool,
    pub matter: bool,
    pub log_reader: bool,
}

pub(crate) fn wait_for_health(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    required: GateRequirements,
) -> Result<(), InstallError> {
    let mut checking = update::enter(controller_dir, UpdateStep::CheckingHealth, HEALTH_GATE_SECS);
    let started = env.clock.now();
    let mut healthy_since = None;
    loop {
        let now = env.clock.now();
        if now.saturating_sub(started) > HEALTH_GATE_LIMIT_SECS {
            return Err(InstallError::HealthGate);
        }
        let sample = env.health.during_gate(now);
        let healthy = sample.core_healthy()
            && (!required.zigbee || sample.zigbee_online)
            && (!required.matter || sample.matter_online)
            && (!required.log_reader || sample.log_reader_answers);
        if healthy {
            let since = *healthy_since.get_or_insert(now);
            let seconds = now.saturating_sub(since);
            checking.set(seconds);
            if seconds >= HEALTH_GATE_SECS {
                return Ok(());
            }
        } else {
            healthy_since = None;
            checking.set(0);
        }
        let next = now.saturating_add(1);
        if !env.clock.wait_until(next) || env.clock.now() <= now {
            return Err(InstallError::HealthGate);
        }
    }
}

fn changed_stack_files(controller_dir: &Path, manifest: &ReleaseManifest) -> Vec<String> {
    manifest
        .stack_files
        .iter()
        .filter(|file| {
            allowed_stack_path(&file.path)
                && std::fs::read(controller_dir.join(&file.path))
                    .ok()
                    .as_deref()
                    != Some(file.contents.as_bytes())
        })
        .map(|file| file.path.clone())
        .collect()
}

fn allowed_stack_path(path: &str) -> bool {
    !path.contains("..") && (STACK_FILES.contains(&path) || path == MATTER_TRUST_ROOT_SCRIPT)
}

pub(crate) fn write_stack_files(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
) -> Result<(), InstallError> {
    for file in &manifest.stack_files {
        if !allowed_stack_path(&file.path) {
            continue;
        }
        files::write(&controller_dir.join(&file.path), &file.contents)
            .map_err(InstallError::Unavailable)?;
    }
    Ok(())
}

pub(crate) fn migrate_zigbee(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
) -> Result<(), InstallError> {
    if manifest.migrations.is_empty() {
        return Ok(());
    }
    let path = controller_dir.join(ZIGBEE_CONFIGURATION);
    let existing = if path.is_file() {
        std::fs::read_to_string(&path)
            .map_err(failed("read", &path))
            .map_err(InstallError::Unavailable)?
    } else {
        String::new()
    };
    let updated = apply_migrations(&existing, &manifest.migrations)?;
    files::write(&path, updated).map_err(InstallError::Unavailable)
}

fn apply_migrations(
    existing: &str,
    migrations: &[SettingMigration],
) -> Result<String, InstallError> {
    for migration in migrations {
        if !MIGRATION_KEYS.contains(&migration.key.as_str()) {
            return Err(InstallError::MigrationRefused);
        }
    }
    let mut blocks = split_top_level(existing);
    for migration in migrations {
        let rendered = render_block(&migration.key, &migration.value);
        if let Some((_, body)) = blocks.iter_mut().find(|(key, _)| key == &migration.key) {
            *body = rendered;
        } else {
            blocks.push((migration.key.clone(), rendered));
        }
    }
    let mut text = blocks.into_iter().map(|(_, body)| body).collect::<String>();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    Ok(text)
}

pub(crate) fn split_top_level(yaml: &str) -> Vec<(String, String)> {
    let mut blocks: Vec<(String, String)> = Vec::new();
    for line in yaml.split_inclusive('\n') {
        if is_top_level_key(line) {
            let key = line
                .trim_end_matches(['\n', '\r'])
                .split_once(':')
                .map(|(key, _)| key.trim().to_string())
                .unwrap_or_default();
            blocks.push((key, String::new()));
        } else if blocks.is_empty() {
            blocks.push((String::new(), String::new()));
        }
        if let Some((_, body)) = blocks.last_mut() {
            body.push_str(line);
        }
    }
    blocks
}

fn is_top_level_key(line: &str) -> bool {
    let trimmed = line.trim_end_matches(['\n', '\r']);
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with(' ')
        || trimmed.starts_with('\t')
    {
        return false;
    }
    let Some((key, _)) = trimmed.split_once(':') else {
        return false;
    };
    !key.is_empty() && !key.contains(' ') && !key.starts_with('-')
}

fn render_block(key: &str, value: &str) -> String {
    let mut rendered = format!("{key}:\n");
    for line in value.split_inclusive('\n') {
        if line.trim().is_empty() {
            if line.contains('\n') {
                rendered.push('\n');
            }
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            rendered.push_str(line);
        } else {
            rendered.push_str("  ");
            rendered.push_str(line);
        }
    }
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    rendered
}

fn snapshot_size(controller_dir: &Path) -> u64 {
    let mut total = 0u64;
    for (source, _) in SNAPSHOT_TREES {
        total = total.saturating_add(tree_size(&controller_dir.join(source)));
    }
    for path in STACK_FILES {
        total = total.saturating_add(file_size(&controller_dir.join(path)));
    }
    total = total.saturating_add(file_size(&controller_dir.join(MATTER_TRUST_ROOT_SCRIPT)));
    for binary in HostBinary::ALL {
        total = total.saturating_add(file_size(&controller_dir.join(binary.path())));
    }
    let generation = current_generation(controller_dir);
    if generation > 0 {
        total = total.saturating_add(file_size(
            &controller_dir.join(BINARY_DIR).join(generation.to_string()),
        ));
    }
    total
}

fn write_snapshot(
    controller_dir: &Path,
    running: &[RunningService],
    zigbee_required: bool,
    matter_required: bool,
    meter: &mut Meter<'_>,
) -> Result<(), String> {
    let root = controller_dir.join(SNAPSHOT_DIR);
    clear_snapshot(controller_dir)?;
    std::fs::create_dir_all(&root).map_err(failed("create", &root))?;
    for (source, dest) in SNAPSHOT_TREES {
        copy_tree(&controller_dir.join(source), &root.join(dest), meter)?;
    }
    for path in STACK_FILES {
        copy_tree(
            &controller_dir.join(path),
            &root.join("stack").join(path),
            meter,
        )?;
    }
    copy_tree(
        &controller_dir.join(MATTER_TRUST_ROOT_SCRIPT),
        &root.join("stack").join(MATTER_TRUST_ROOT_SCRIPT),
        meter,
    )?;
    for binary in HostBinary::ALL {
        copy_tree(
            &controller_dir.join(binary.path()),
            &root.join(binary.previous()),
            meter,
        )?;
    }
    let generation = current_generation(controller_dir);
    if generation > 0 {
        copy_tree(
            &controller_dir.join(BINARY_DIR).join(generation.to_string()),
            &root.join("previous-updater"),
            meter,
        )?;
    }
    crate::rollback::capture(
        controller_dir,
        &root,
        running,
        zigbee_required,
        matter_required,
        generation,
    )
}

pub(crate) fn clear_snapshot(controller_dir: &Path) -> Result<(), String> {
    let root = controller_dir.join(SNAPSHOT_DIR);
    if !root.exists() {
        return Ok(());
    }
    std::fs::remove_dir_all(&root).map_err(failed("remove", &root))
}

pub(crate) fn copy_tree(source: &Path, dest: &Path, meter: &mut Meter<'_>) -> Result<(), String> {
    if !source.exists() {
        return Ok(());
    }
    let copy_failed = |error: std::io::Error| {
        format!(
            "could not copy {} to {}: {error}",
            source.display(),
            dest.display()
        )
    };
    let metadata = std::fs::metadata(source).map_err(copy_failed)?;
    if metadata.is_file() {
        files::create_parent(dest)?;
        let copied = std::fs::copy(source, dest).map_err(copy_failed)?;
        files::keep_metadata(dest, &metadata).map_err(copy_failed)?;
        meter.add(copied);
        return Ok(());
    }
    let entries = std::fs::read_dir(source).map_err(copy_failed)?;
    std::fs::create_dir_all(dest).map_err(copy_failed)?;
    for entry in entries {
        let entry = entry.map_err(copy_failed)?;
        copy_tree(&entry.path(), &dest.join(entry.file_name()), meter)?;
    }
    files::keep_metadata(dest, &metadata).map_err(copy_failed)
}

pub(crate) fn tree_size(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    if path.is_file() {
        return file_size(path);
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    entries.flatten().fold(0, |total, entry| {
        total.saturating_add(tree_size(&entry.path()))
    })
}

fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

pub(crate) fn current_generation(controller_dir: &Path) -> u64 {
    std::fs::read_to_string(controller_dir.join(GENERATION_FILE))
        .ok()
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or(0)
}

pub(crate) fn commit_binary(controller_dir: &Path, bytes: &[u8]) -> Result<(), InstallError> {
    let next = current_generation(controller_dir).saturating_add(1);
    let path = controller_dir.join(BINARY_DIR).join(next.to_string());
    files::write_executable(&path, bytes)
        .and_then(|()| files::write(&controller_dir.join(GENERATION_FILE), format!("{next}\n")))
        .map_err(InstallError::Unavailable)
}

fn record_installed(
    controller_dir: &Path,
    manifest: &ReleaseManifest,
    arch: UpdaterArch,
) -> Result<(), InstallError> {
    let mut stored = read_stored_release(controller_dir)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?
        .unwrap_or_default();
    if stored.channel.is_none() {
        stored.channel = Some(ReleaseChannel::Stable);
    }
    stored.platform_version = Some(manifest.platform_version.clone());
    stored.services = manifest.services.clone();
    stored.build_identity = crate::build_identity::build_identity(manifest, arch);
    write_stored_release(controller_dir, &stored)
        .map_err(|error| InstallError::Unavailable(error.to_string()))
}

fn mark_hourly_check(controller_dir: &Path, now: u64) -> Result<(), InstallError> {
    let mut stored = read_stored_release(controller_dir)
        .map_err(|error| InstallError::Unavailable(error.to_string()))?
        .unwrap_or_default();
    stored.last_hourly_check = Some(now);
    write_stored_release(controller_dir, &stored)
        .map_err(|error| InstallError::Unavailable(error.to_string()))
}

pub fn set_maintenance_flag(controller_dir: &Path, held: bool) -> Result<(), String> {
    let path = controller_dir.join(MAINTENANCE_FILE);
    if held {
        files::write(&path, b"1\n")
    } else if path.exists() {
        std::fs::remove_file(&path).map_err(failed("remove", &path))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as BASE64;

    use super::{
        BINARY_DIR, HEALTH_GATE_LIMIT_SECS, HealthView, InstallError, LOG_READER_BINARY,
        MAINTENANCE_FILE, SNAPSHOT_DIR, UpdaterArch,
    };
    use crate::manifest::{ReleaseManifest, StackFile};
    use crate::test_support::*;
    use crate::{HostBinary, ReleaseChannel, installed_release_path, load_release_key, status};

    #[test]
    fn an_install_keeps_home_data_and_commits_the_binary_only_after_the_gate() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = release_manifest(pinned_services(9), false);
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");

        let log = world.log.lock().unwrap().clone();
        let space = log
            .iter()
            .position(|line| line.starts_with("space"))
            .unwrap();
        let quiesce = log
            .iter()
            .position(|line| line.starts_with("quiesce"))
            .unwrap();
        let recreate = log
            .iter()
            .position(|line| line.starts_with("recreate"))
            .unwrap();
        let health = log
            .iter()
            .position(|line| line.starts_with("health"))
            .unwrap();
        assert!(space < quiesce && quiesce < recreate && recreate < health);
        assert!(log[space].contains("maintenance=false"));
        assert!(
            log[quiesce].contains("maintenance=true") && log[quiesce].contains("snapshot=false")
        );
        assert!(
            log[recreate].contains("snapshot=true") && log[recreate].contains("maintenance=true")
        );
        assert!(
            log.iter()
                .filter(|line| line.starts_with("health"))
                .all(|line| { line.contains("maintenance=true") && line.contains("generation=1") })
        );

        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert!(home.path().join(SNAPSHOT_DIR).is_dir());
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("2")).unwrap(),
            AMD64_UPDATER
        );
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("1")).unwrap(),
            PREVIOUS_UPDATER
        );
        assert_ne!(
            fs::read(home.path().join(BINARY_DIR).join("2")).unwrap(),
            ARM64_UPDATER
        );

        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Stable));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(stored.hourly_check_seconds, Some(7200));
        assert!(
            stored
                .services
                .iter()
                .any(|service| service.service == "nemu-matter" && service.digest == digest(9))
        );

        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert_eq!(report.platform_version, "0.4.10");
        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert!(!report.newer_release_available);
        assert!(!report.maintenance_mode);
        assert!(report.rollback_snapshot_available);

        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            manifest.stack_files[0].contents
        );
        assert!(
            fs::read_to_string(home.path().join("docker-compose.yml"))
                .unwrap()
                .contains("@sha256:")
        );
        assert_eq!(
            fs::read_to_string(home.path().join("mosquitto/mosquitto.conf")).unwrap(),
            "listener 1883\nallow_anonymous false\n"
        );
        assert!(
            fs::read_to_string(home.path().join(".env"))
                .unwrap()
                .starts_with("POSTGRES_PASSWORD=secret-value\nNEMU_ZIGBEE_DEVICE=/dev/ttyUSB0\n")
        );
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.override.yml")).unwrap(),
            "services:\n  zigbee2mqtt:\n    devices:\n      - \"/dev/ttyUSB0:/dev/ttyACM0\"\n"
        );
        let zigbee =
            fs::read_to_string(home.path().join("zigbee2mqtt/configuration.yaml")).unwrap();
        assert!(zigbee.contains("server: mqtt://mosquitto:1883"), "{zigbee}");
        assert!(!zigbee.contains("mqtt://old:1883"), "{zigbee}");
        assert!(zigbee.contains("port: /dev/ttyUSB0"), "{zigbee}");
        assert!(zigbee.contains("friendly_name: Lamp"), "{zigbee}");
        assert!(zigbee.contains("enabled: true"), "{zigbee}");
        assert_eq!(
            fs::read(home.path().join("zigbee2mqtt/coordinator_backup.json")).unwrap(),
            b"{\"network\":1}"
        );
        assert_eq!(
            fs::read(home.path().join("fetch-matter-roots.sh")).unwrap(),
            b"#!/bin/sh\necho new-roots\n"
        );
        assert!(world.reran_trust_roots.load(Ordering::SeqCst));
        assert_eq!(
            fs::read(home.path().join("volumes/matter/fabric")).unwrap(),
            b"matter-fabric"
        );
        assert_eq!(
            fs::read(home.path().join("history/energy.json")).unwrap(),
            b"history-kept"
        );
        assert_eq!(
            fs::read(home.path().join("volumes/postgres/PG_VERSION")).unwrap(),
            b"16\n"
        );

        let snapshot = home.path().join(SNAPSHOT_DIR);
        assert_eq!(
            fs::read(snapshot.join("postgres/PG_VERSION")).unwrap(),
            b"16\n"
        );
        assert_eq!(
            fs::read(snapshot.join("identity/controller-id")).unwrap(),
            b"controller-1"
        );
        assert_eq!(
            fs::read(snapshot.join("identity/keypair")).unwrap(),
            b"private-key"
        );
        assert_eq!(
            fs::read(snapshot.join("adapters/zigbee2mqtt/database.db")).unwrap(),
            b"zigbee-db"
        );
        assert_eq!(
            fs::read(snapshot.join("adapters/zigbee2mqtt/coordinator_backup.json")).unwrap(),
            b"{\"network\":1}"
        );
        assert_eq!(
            fs::read(snapshot.join("adapters/zigbee2mqtt/configuration.yaml")).unwrap(),
            zigbee_configuration().into_bytes()
        );
        assert_eq!(
            fs::read(snapshot.join("adapters/matter/fabric")).unwrap(),
            b"matter-fabric"
        );
        assert_eq!(
            fs::read(snapshot.join("adapters/mosquitto/mosquitto.db")).unwrap(),
            b"broker"
        );

        let recreated = world.recreated_services();
        assert!(
            recreated.contains(&"nemu-matter".to_string()),
            "{recreated:?}"
        );
        assert!(
            recreated.contains(&"mosquitto".to_string()),
            "{recreated:?}"
        );
        assert!(
            !recreated.contains(&"postgres".to_string()),
            "{recreated:?}"
        );
        assert!(
            !recreated.contains(&"nemu-core".to_string()),
            "{recreated:?}"
        );
        assert!(
            !recreated.contains(&"zigbee2mqtt".to_string()),
            "{recreated:?}"
        );
    }

    fn seed_postgres(home: &Path, bytes: u64) {
        let postgres = home.join("volumes/postgres");
        fs::create_dir_all(&postgres).unwrap();
        fs::File::create(postgres.join("base"))
            .unwrap()
            .set_len(bytes)
            .unwrap();
    }

    fn installed_env(home: &Path, env: &str) -> String {
        fs::write(home.join(".env"), env).unwrap();
        let world = World::new(home);
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = release_manifest(pinned_services(9), false);
        let host = host_for(signed_with(&manifest, &release_signing_key()));
        run_install(home, &world, &host).expect("install");
        fs::read_to_string(home.join(".env")).unwrap()
    }

    #[test]
    fn an_install_keeps_the_passwords_a_home_has() {
        let home = TempHome::new();
        seed_home(home.path());
        let env = "POSTGRES_PASSWORD=secret-value\nVALKEY_PASSWORD=chosen\nMQTT_CORE_PASSWORD=core\nMQTT_ZIGBEE2MQTT_PASSWORD=zigbee\nMQTT_MATTER_PASSWORD=matter\n";

        assert_eq!(installed_env(home.path(), env), env);
    }

    #[test]
    fn a_small_controller_updates_when_the_snapshot_fits_in_its_free_space() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_postgres(home.path(), 3 * GIB);
        let world = World::new(home.path());
        world.total.store(15_068_135_424, Ordering::SeqCst);
        world.free.store(5 * GIB, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("snapshot fits");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
    }

    #[test]
    fn the_kept_rollback_snapshot_counts_as_room_for_the_next_one() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_postgres(home.path(), 3 * GIB);
        let kept = home.path().join(SNAPSHOT_DIR).join("postgres");
        fs::create_dir_all(&kept).unwrap();
        fs::File::create(kept.join("base"))
            .unwrap()
            .set_len(3 * GIB)
            .unwrap();
        let world = World::new(home.path());
        world.free.store(2 * GIB, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("old snapshot makes room");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
    }

    #[test]
    fn superseded_release_images_are_removed_to_make_room_for_the_next_release() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_postgres(home.path(), 3 * GIB);
        let world = World::new(home.path());
        world.free.store(GIB, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        *world.images.lock().unwrap() = [7, 8, 3]
            .into_iter()
            .map(|n| ("example/nemu-matter".to_string(), digest(n), 2 * GIB))
            .collect();
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("superseded images make room");

        let kept: Vec<String> = world
            .images
            .lock()
            .unwrap()
            .iter()
            .filter(|(repository, _, _)| repository == "example/nemu-matter")
            .map(|(_, digest, _)| digest.clone())
            .collect();
        assert_eq!(kept, vec![digest(3), digest(9)]);
    }

    #[test]
    fn an_incoming_image_downloaded_by_an_earlier_attempt_is_kept() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        *world.images.lock().unwrap() = [3, 9]
            .into_iter()
            .map(|n| ("example/nemu-matter".to_string(), digest(n), GIB))
            .collect();
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("install");

        assert!(
            world
                .images
                .lock()
                .unwrap()
                .iter()
                .any(|(_, held, bytes)| *held == digest(9) && *bytes == GIB),
            "the downloaded incoming image was removed and downloaded again"
        );
    }

    #[test]
    fn an_hourly_check_refused_for_space_waits_for_the_next_interval() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_postgres(home.path(), 3 * GIB);
        let world = World::new(home.path());
        world.free.store(GIB, Ordering::SeqCst);
        world.now.store(7200, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        assert_eq!(
            run_hourly(home.path(), &world, &host),
            Err(InstallError::InsufficientSpace)
        );
        assert_eq!(read_stored(home.path()).last_hourly_check, Some(7200));
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn an_hourly_check_whose_image_download_fails_waits_for_the_next_interval() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world.pull_failures.store(1, Ordering::SeqCst);
        world.now.store(7200, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        assert!(matches!(
            run_hourly(home.path(), &world, &host),
            Err(InstallError::PullFailed(_))
        ));
        assert_eq!(read_stored(home.path()).last_hourly_check, Some(7200));
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn a_release_is_refused_when_the_snapshot_does_not_fit_in_free_space() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_postgres(home.path(), 3 * GIB);
        let world = World::new(home.path());
        world.free.store(3 * GIB, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("needs room");
        assert_eq!(error, InstallError::InsufficientSpace);
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert_eq!(
            fs::read(home.path().join("history/energy.json")).unwrap(),
            b"history-kept"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert!(world.recreated_services().is_empty());
    }

    #[test]
    fn a_disallowed_zigbee_migration_is_refused_before_anything_changes() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), true),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("serial stays");
        assert_eq!(error, InstallError::MigrationRefused);
        assert_eq!(
            fs::read_to_string(home.path().join("zigbee2mqtt/configuration.yaml")).unwrap(),
            zigbee_configuration()
        );
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn only_the_confirmed_release_is_installed() {
        let home = TempHome::new();
        seed_home(home.path());
        let before = fs::read(installed_release_path(home.path())).unwrap();
        let world = World::new(home.path());
        let key = release_signing_key();
        let manifest = release_manifest(pinned_services(9), false);
        let host = host_for(signed_with(&manifest, &key));

        let error = run_install_confirming(home.path(), &world, &host, &key, Some("0.4.99"))
            .expect_err("another Release");
        assert_eq!(error, InstallError::ReleaseChanged);
        assert_eq!(
            fs::read(installed_release_path(home.path())).unwrap(),
            before
        );
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());

        let confirmed = manifest.platform_version.as_str();
        run_install_confirming(home.path(), &world, &host, &key, Some(confirmed))
            .expect("the confirmed Release");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some(confirmed)
        );
    }

    #[test]
    fn an_install_waits_for_a_backup_holding_the_host_lock() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = std::sync::Arc::new(World::new(home.path()));
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = release_manifest(pinned_services(9), false);
        let host = std::sync::Arc::new(host_for(signed_with(&manifest, &release_signing_key())));
        let backup =
            crate::HostLock::acquire(home.path(), crate::HostJob::Backup).expect("backup lock");

        let dir = home.path().to_path_buf();
        let installing = {
            let world = std::sync::Arc::clone(&world);
            let host = std::sync::Arc::clone(&host);
            std::thread::spawn(move || run_install(&dir, &world, &host))
        };
        std::thread::sleep(std::time::Duration::from_millis(300));
        let quiesced_during_backup = world
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.starts_with("quiesce"));
        drop(backup);
        installing
            .join()
            .unwrap()
            .expect("install after the backup");

        assert!(!quiesced_during_backup);
        assert!(
            world
                .log
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.starts_with("quiesce"))
        );
    }

    #[test]
    fn a_bad_signature_does_not_change_the_home() {
        let home = TempHome::new();
        seed_home(home.path());
        let before = fs::read(installed_release_path(home.path())).unwrap();
        let world = World::new(home.path());
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &other_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("signature");
        assert_eq!(error, InstallError::Rejected);
        assert_eq!(
            fs::read(installed_release_path(home.path())).unwrap(),
            before
        );
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
    }

    fn with_log_reader(mut manifest: ReleaseManifest) -> ReleaseManifest {
        for (arch, bytes) in [
            (UpdaterArch::Amd64, AMD64_LOG_READER),
            (UpdaterArch::Arm64, b"arm64-log-reader-2".as_slice()),
        ] {
            manifest.stack_files.push(StackFile {
                path: crate::HostBinary::LogReader.stack_path(arch).to_string(),
                contents: BASE64.encode(bytes),
            });
        }
        manifest
    }

    fn seed_log_reader(home: &Path) {
        fs::create_dir_all(home.join(LOG_READER_BINARY).parent().unwrap()).unwrap();
        fs::write(home.join(LOG_READER_BINARY), PREVIOUS_LOG_READER).unwrap();
    }

    fn log_reader_silent() -> HealthView {
        HealthView {
            log_reader_answers: false,
            ..healthy()
        }
    }

    fn log_reader_restarts(world: &World) -> usize {
        world
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line.starts_with("restart-log-reader"))
            .count()
    }

    #[test]
    fn a_release_replaces_the_log_reader_and_the_gate_waits_for_it_to_answer() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_log_reader(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        *world.during.lock().unwrap() = vec![(0, log_reader_silent()), (90, healthy())];
        let manifest = with_log_reader(release_manifest(pinned_services(9), false));
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");

        assert_eq!(
            fs::read(home.path().join(LOG_READER_BINARY)).unwrap(),
            AMD64_LOG_READER
        );
        let log = world.log.lock().unwrap().clone();
        let restart = log
            .iter()
            .position(|line| line.starts_with("restart-log-reader"))
            .expect("restarted");
        let health = log
            .iter()
            .position(|line| line.starts_with("health"))
            .unwrap();
        assert!(restart < health);
        assert!(log[restart].contains("maintenance=true"));
        assert!(world.now.load(Ordering::SeqCst) >= 90);
        assert!(!home.path().join("log-reader/amd64.base64").exists());
    }

    #[test]
    fn a_log_reader_that_never_answers_fails_the_gate_and_the_previous_one_returns() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_log_reader(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS * 3, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        *world.during.lock().unwrap() = vec![(0, log_reader_silent())];
        let manifest = with_log_reader(release_manifest(pinned_services(9), false));
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        let error = run_install(home.path(), &world, &host).expect_err("gate");

        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(
            fs::read(home.path().join(LOG_READER_BINARY)).unwrap(),
            PREVIOUS_LOG_READER
        );
        assert_eq!(log_reader_restarts(&world), 2);
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn an_unchanged_log_reader_is_not_restarted() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::create_dir_all(home.path().join("log-reader")).unwrap();
        fs::write(home.path().join(LOG_READER_BINARY), AMD64_LOG_READER).unwrap();
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = with_log_reader(release_manifest(pinned_services(9), false));
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");

        assert_eq!(log_reader_restarts(&world), 0);
    }

    #[test]
    fn a_log_reader_already_in_place_that_does_not_answer_is_started() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::create_dir_all(home.path().join("log-reader")).unwrap();
        fs::write(home.path().join(LOG_READER_BINARY), AMD64_LOG_READER).unwrap();
        let world = World::new(home.path());
        *world.before.lock().unwrap() = log_reader_silent();
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = with_log_reader(release_manifest(pinned_services(9), false));
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");

        assert_eq!(log_reader_restarts(&world), 1);
    }

    #[test]
    fn a_release_without_a_log_reader_leaves_it_alone_and_does_not_wait_for_it() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_log_reader(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        *world.during.lock().unwrap() = vec![(0, log_reader_silent())];
        let manifest = release_manifest(pinned_services(9), false);
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");

        assert_eq!(
            fs::read(home.path().join(LOG_READER_BINARY)).unwrap(),
            PREVIOUS_LOG_READER
        );
        assert_eq!(log_reader_restarts(&world), 0);
    }

    #[test]
    fn a_log_reader_that_is_not_base64_is_rejected_before_anything_changes() {
        let home = TempHome::new();
        seed_home(home.path());
        seed_log_reader(home.path());
        let world = World::new(home.path());
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.stack_files.push(StackFile {
            path: crate::HostBinary::LogReader
                .stack_path(UpdaterArch::Amd64)
                .to_string(),
            contents: "not base64!".to_string(),
        });
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        let error = run_install(home.path(), &world, &host).expect_err("rejected");

        assert_eq!(error, InstallError::Rejected);
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
        assert_eq!(
            fs::read(home.path().join(LOG_READER_BINARY)).unwrap(),
            PREVIOUS_LOG_READER
        );
    }

    const UNGATED: [HostBinary; 2] = [HostBinary::Archiver, HostBinary::Restarter];

    fn carrying(mut manifest: ReleaseManifest, binary: HostBinary) -> ReleaseManifest {
        for (arch, bytes) in [
            (UpdaterArch::Amd64, AMD64_HOST_BINARY),
            (UpdaterArch::Arm64, b"arm64-host-binary-2".as_slice()),
        ] {
            manifest.stack_files.push(StackFile {
                path: binary.stack_path(arch).to_string(),
                contents: BASE64.encode(bytes),
            });
        }
        manifest
    }

    fn seed_binary(home: &Path, binary: HostBinary, bytes: &[u8]) {
        let path = home.join(binary.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn restarts(world: &World, binary: HostBinary) -> usize {
        let restart = format!("restart-{}", binary.display_name().to_lowercase());
        world
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line.starts_with(&restart))
            .count()
    }

    #[test]
    fn a_release_installs_the_archiver_and_the_restarter_and_restarts_them_before_the_gate() {
        for (binary, restart) in [
            (HostBinary::Archiver, "restart-archiver"),
            (HostBinary::Restarter, "restart-restarter"),
        ] {
            let home = TempHome::new();
            seed_home(home.path());
            let world = World::new(home.path());
            *world.services.lock().unwrap() = running_like_release(3);
            let manifest = carrying(release_manifest(pinned_services(9), false), binary);
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            run_install(home.path(), &world, &host).expect("install");

            assert_eq!(
                fs::read(home.path().join(binary.path())).unwrap(),
                AMD64_HOST_BINARY
            );
            let log = world.log.lock().unwrap().clone();
            let restart = log
                .iter()
                .position(|line| line.starts_with(restart))
                .expect("restarted");
            let health = log
                .iter()
                .position(|line| line.starts_with("health"))
                .unwrap();
            assert!(restart < health);
            assert!(
                !home
                    .path()
                    .join(binary.stack_path(UpdaterArch::Amd64))
                    .exists()
            );
        }
    }

    #[test]
    fn an_unchanged_archiver_or_restarter_is_not_restarted() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, AMD64_HOST_BINARY);
            let world = World::new(home.path());
            *world.services.lock().unwrap() = running_like_release(3);
            let manifest = carrying(release_manifest(pinned_services(9), false), binary);
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            run_install(home.path(), &world, &host).expect("install");

            assert_eq!(restarts(&world, binary), 0);
        }
    }

    #[test]
    fn a_release_restarts_a_daemon_whose_unit_changed_and_whose_binary_did_not() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, AMD64_HOST_BINARY);
            let world = World::new(home.path());
            *world.services.lock().unwrap() = running_like_release(3);
            *world.outdated_units.lock().unwrap() = vec![binary];
            let manifest = carrying(release_manifest(pinned_services(9), false), binary);
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            run_install(home.path(), &world, &host).expect("install");

            assert_eq!(restarts(&world, binary), 1);
        }
    }

    #[test]
    fn a_new_updater_restarts_each_daemon_whose_unit_it_writes_differently_once() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        seed_binary(home.path(), HostBinary::LogReader, AMD64_LOG_READER);
        seed_binary(home.path(), HostBinary::Archiver, AMD64_HOST_BINARY);
        let world = due_world(home.path());
        *world.outdated_units.lock().unwrap() = vec![HostBinary::Archiver, HostBinary::Restarter];
        let host = host_with_restarter();

        renew_units(home.path(), &world, &host).unwrap();
        renew_units(home.path(), &world, &host).unwrap();

        assert_eq!(restarts(&world, HostBinary::LogReader), 0);
        assert_eq!(restarts(&world, HostBinary::Archiver), 1);
        assert_eq!(restarts(&world, HostBinary::Restarter), 0);
    }

    #[test]
    fn a_unit_is_renewed_only_after_the_job_that_holds_the_host_lock_and_not_in_maintenance() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        seed_binary(home.path(), HostBinary::Archiver, AMD64_HOST_BINARY);
        let world = due_world(home.path());
        *world.outdated_units.lock().unwrap() = vec![HostBinary::Archiver];
        let host = host_with_restarter();
        let maintenance = home.path().join(MAINTENANCE_FILE);

        fs::write(&maintenance, b"1\n").unwrap();
        renew_units(home.path(), &world, &host).unwrap();
        assert_eq!(restarts(&world, HostBinary::Archiver), 0);
        fs::remove_file(&maintenance).unwrap();

        let backup = crate::HostLock::acquire(home.path(), crate::HostJob::Backup).unwrap();
        std::thread::scope(|scope| {
            let renewal = scope.spawn(|| renew_units(home.path(), &world, &host));
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert_eq!(restarts(&world, HostBinary::Archiver), 0);
            drop(backup);
            renewal.join().unwrap().unwrap();
        });
        assert_eq!(restarts(&world, HostBinary::Archiver), 1);
    }

    #[test]
    fn a_release_without_an_archiver_or_restarter_leaves_it_alone() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, PREVIOUS_HOST_BINARY);
            let world = World::new(home.path());
            *world.services.lock().unwrap() = running_like_release(3);
            let manifest = release_manifest(pinned_services(9), false);
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            run_install(home.path(), &world, &host).expect("install");

            assert_eq!(
                fs::read(home.path().join(binary.path())).unwrap(),
                PREVIOUS_HOST_BINARY
            );
            assert_eq!(restarts(&world, binary), 0);
        }
    }

    #[test]
    fn a_failed_gate_brings_back_the_previous_archiver_and_restarter() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, PREVIOUS_HOST_BINARY);
            let world = World::new(home.path());
            world
                .horizon
                .store(HEALTH_GATE_LIMIT_SECS * 3, Ordering::SeqCst);
            *world.services.lock().unwrap() = running_like_release(3);
            let mut down = healthy();
            down.postgres_ok = false;
            *world.during.lock().unwrap() = vec![(0, down)];
            let manifest = carrying(release_manifest(pinned_services(9), false), binary);
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            let error = run_install(home.path(), &world, &host).expect_err("gate");

            assert_eq!(error, InstallError::HealthGate);
            assert_eq!(
                fs::read(home.path().join(binary.path())).unwrap(),
                PREVIOUS_HOST_BINARY
            );
            assert_eq!(restarts(&world, binary), 2);
        }
    }

    #[test]
    fn an_owner_rollback_brings_back_the_previous_archiver_and_restarter() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, PREVIOUS_HOST_BINARY);
            let world = World::new(home.path());
            *world.services.lock().unwrap() = running_like_release(3);
            let manifest = carrying(release_manifest(pinned_services(9), false), binary);
            let host = host_for(signed_with(&manifest, &release_signing_key()));
            run_install(home.path(), &world, &host).expect("install");

            run_rollback(home.path(), &world, &host).expect("rollback");

            assert_eq!(
                fs::read(home.path().join(binary.path())).unwrap(),
                PREVIOUS_HOST_BINARY
            );
            assert_eq!(restarts(&world, binary), 2);
        }
    }

    #[test]
    fn an_owner_rollback_to_a_release_from_before_the_restarter_leaves_it_alone() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let manifest = carrying(
            release_manifest(pinned_services(9), false),
            HostBinary::Restarter,
        );
        let host = host_for(signed_with(&manifest, &release_signing_key()));
        run_install(home.path(), &world, &host).expect("install");

        run_rollback(home.path(), &world, &host).expect("rollback");

        assert_eq!(
            fs::read(home.path().join(HostBinary::Restarter.path())).unwrap(),
            AMD64_HOST_BINARY
        );
        assert_eq!(restarts(&world, HostBinary::Restarter), 1);
    }

    #[test]
    fn an_archiver_or_restarter_that_is_not_base64_is_rejected_before_anything_changes() {
        for binary in UNGATED {
            let home = TempHome::new();
            seed_home(home.path());
            seed_binary(home.path(), binary, PREVIOUS_HOST_BINARY);
            let world = World::new(home.path());
            let mut manifest = release_manifest(pinned_services(9), false);
            manifest.stack_files.push(StackFile {
                path: binary.stack_path(UpdaterArch::Amd64).to_string(),
                contents: "not base64!".to_string(),
            });
            let host = host_for(signed_with(&manifest, &release_signing_key()));

            let error = run_install(home.path(), &world, &host).expect_err("rejected");

            assert_eq!(error, InstallError::Rejected);
            assert!(!home.path().join(SNAPSHOT_DIR).exists());
        }
    }

    fn updated_by_an_older_updater(home: &Path) {
        seed_home(home);
        let mut stored = read_stored(home);
        stored.platform_version = Some("0.4.10".to_string());
        stored.last_hourly_check = Some(0);
        fs::write(
            installed_release_path(home),
            serde_json::to_vec_pretty(&stored).unwrap(),
        )
        .unwrap();
    }

    fn due_world(home: &Path) -> World {
        let world = World::new(home);
        world.now.store(7200, Ordering::SeqCst);
        world
    }

    fn host_with_restarter() -> FakeHost {
        let manifest = carrying(
            release_manifest(pinned_services(9), false),
            HostBinary::Restarter,
        );
        host_for(signed_with(&manifest, &release_signing_key()))
    }

    #[test]
    fn the_hourly_check_installs_a_daemon_an_older_updater_left_out() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let world = due_world(home.path());
        let host = host_with_restarter();

        assert!(!run_hourly(home.path(), &world, &host).unwrap());

        assert_eq!(
            fs::read(home.path().join(HostBinary::Restarter.path())).unwrap(),
            AMD64_HOST_BINARY
        );
        assert_eq!(restarts(&world, HostBinary::Restarter), 1);

        world.now.store(14_400, Ordering::SeqCst);
        assert!(!run_hourly(home.path(), &world, &host).unwrap());
        assert_eq!(restarts(&world, HostBinary::Restarter), 1);
    }

    #[test]
    fn a_crash_while_adding_a_daemon_leaves_it_missing_or_enabled() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let world = due_world(home.path());
        let binary = home.path().join(HostBinary::Restarter.path());
        let missing_when_enabled = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&missing_when_enabled);
        *world.enable_hook.lock().unwrap() = Some(Box::new(move || {
            seen.store(!binary.exists(), Ordering::SeqCst)
        }));

        assert!(!run_hourly(home.path(), &world, &host_with_restarter()).unwrap());

        assert!(missing_when_enabled.load(Ordering::SeqCst));
        assert_eq!(restarts(&world, HostBinary::Restarter), 1);
    }

    #[test]
    fn the_hourly_check_leaves_a_daemon_in_place_alone() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        seed_binary(home.path(), HostBinary::Restarter, PREVIOUS_HOST_BINARY);
        let world = due_world(home.path());

        assert!(!run_hourly(home.path(), &world, &host_with_restarter()).unwrap());

        assert_eq!(
            fs::read(home.path().join(HostBinary::Restarter.path())).unwrap(),
            PREVIOUS_HOST_BINARY
        );
        assert_eq!(restarts(&world, HostBinary::Restarter), 0);
    }

    #[test]
    fn a_missing_daemon_is_not_taken_from_another_release() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let mut stored = read_stored(home.path());
        stored.platform_version = Some("0.4.11".to_string());
        fs::write(
            installed_release_path(home.path()),
            serde_json::to_vec_pretty(&stored).unwrap(),
        )
        .unwrap();
        let world = due_world(home.path());

        assert!(!run_hourly(home.path(), &world, &host_with_restarter()).unwrap());

        assert!(!home.path().join(HostBinary::Restarter.path()).exists());
        assert_eq!(restarts(&world, HostBinary::Restarter), 0);
    }

    #[test]
    fn a_missing_daemon_is_not_installed_from_a_manifest_that_does_not_verify() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let world = due_world(home.path());
        let manifest = carrying(
            release_manifest(pinned_services(9), false),
            HostBinary::Restarter,
        );
        let host = host_for(signed_with(&manifest, &other_signing_key()));

        assert_eq!(
            install_missing(home.path(), &world, &host),
            Err(InstallError::Rejected)
        );

        assert!(!home.path().join(HostBinary::Restarter.path()).exists());
        assert_eq!(restarts(&world, HostBinary::Restarter), 0);
    }

    #[test]
    fn a_missing_daemon_is_not_installed_in_maintenance() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        fs::write(home.path().join(MAINTENANCE_FILE), b"1\n").unwrap();
        let world = due_world(home.path());

        install_missing(home.path(), &world, &host_with_restarter()).unwrap();
        assert!(!run_hourly(home.path(), &world, &host_with_restarter()).unwrap());

        assert!(!home.path().join(HostBinary::Restarter.path()).exists());
        assert_eq!(restarts(&world, HostBinary::Restarter), 0);
    }

    #[test]
    fn a_missing_daemon_waits_for_the_job_that_holds_the_host_lock() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let world = due_world(home.path());
        let backup = crate::HostLock::acquire(home.path(), crate::HostJob::Backup).unwrap();

        std::thread::scope(|scope| {
            let install =
                scope.spawn(|| install_missing(home.path(), &world, &host_with_restarter()));
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert!(!home.path().join(HostBinary::Restarter.path()).exists());
            drop(backup);
            install.join().unwrap().unwrap();
        });

        assert_eq!(restarts(&world, HostBinary::Restarter), 1);
    }

    #[test]
    fn a_missing_daemon_that_did_not_start_is_tried_again() {
        let home = TempHome::new();
        updated_by_an_older_updater(home.path());
        let world = due_world(home.path());
        world.binary_restart_failures.store(1, Ordering::SeqCst);
        let host = host_with_restarter();

        install_missing(home.path(), &world, &host).expect_err("it did not start");
        install_missing(home.path(), &world, &host).expect("tried again");

        assert_eq!(restarts(&world, HostBinary::Restarter), 2);
        assert_eq!(
            fs::read(home.path().join(HostBinary::Restarter.path())).unwrap(),
            AMD64_HOST_BINARY
        );
    }

    #[test]
    fn a_failed_health_gate_keeps_the_snapshot_and_does_not_commit_the_release() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 50, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut down = healthy();
        down.postgres_ok = false;
        down.mosquitto_ok = false;
        *world.during.lock().unwrap() = vec![(0, down)];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("gate");
        assert_eq!(error, InstallError::HealthGate);
        assert!(home.path().join(MAINTENANCE_FILE).is_file());
        assert!(home.path().join(SNAPSHOT_DIR).is_dir());
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(BINARY_DIR).join("2").exists());
        let stored = read_stored(home.path());
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.9"));
        assert!(stored.services.is_empty());
        assert_eq!(
            fs::read(home.path().join("history/energy.json")).unwrap(),
            b"history-kept"
        );
        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert!(report.maintenance_mode);
        assert!(report.rollback_snapshot_available);
        assert!(report.rollback_stuck);
        assert_eq!(report.platform_version, "0.4.9");
    }

    #[test]
    fn an_adapter_that_was_already_down_does_not_fail_the_gate() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let mut before = healthy();
        before.matter_online = false;
        *world.before.lock().unwrap() = before.clone();
        let mut early = before.clone();
        early.zigbee_online = false;
        let mut later = before;
        later.zigbee_online = true;
        later.internet_reachable = false;
        later.convex_reachable = false;
        later.devices_online = false;
        *world.during.lock().unwrap() = vec![(0, early), (10, later)];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("matter was already down");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
    }

    #[test]
    fn an_adapter_that_stays_down_fails_the_gate() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 50, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut during = healthy();
        during.zigbee_online = false;
        *world.during.lock().unwrap() = vec![(0, during)];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("zigbee stayed down");
        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert!(home.path().join(MAINTENANCE_FILE).is_file());
    }

    #[test]
    fn when_core_did_not_answer_only_core_health_is_required() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let mut before = healthy();
        before.answered = false;
        before.postgres_ok = false;
        before.mosquitto_ok = false;
        before.zigbee_online = true;
        *world.before.lock().unwrap() = before;
        let mut during = healthy();
        during.zigbee_online = false;
        during.matter_online = false;
        during.internet_reachable = false;
        during.convex_reachable = false;
        during.devices_online = false;
        *world.during.lock().unwrap() = vec![(0, during)];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        run_install(home.path(), &world, &host).expect("core recovery");
        assert_eq!(generation(home.path()), "2");
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
    }

    #[test]
    fn fifty_nine_seconds_of_health_does_not_commit_the_binary() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 50, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut crashed = healthy();
        crashed.answered = false;
        *world.during.lock().unwrap() = vec![(0, healthy()), (59, crashed)];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("short health");
        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(BINARY_DIR).join("2").exists());
    }

    #[test]
    fn the_hourly_check_installs_a_newer_release_without_an_owner() {
        let home = TempHome::new();
        seed_home(home.path());
        let stored = read_stored(home.path());
        let mut due_later = stored.clone();
        due_later.hourly_check_seconds = Some(3600);
        due_later.last_hourly_check = Some(0);
        fs::write(
            installed_release_path(home.path()),
            serde_json::to_vec_pretty(&due_later).unwrap(),
        )
        .unwrap();
        let world = World::new(home.path());
        world.now.store(10, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        assert!(!run_hourly(home.path(), &world, &host).unwrap());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert_eq!(read_stored(home.path()).hourly_check_seconds, Some(3600));

        world.now.store(3600, Ordering::SeqCst);
        assert!(run_hourly(home.path(), &world, &host).unwrap());
        let stored = read_stored(home.path());
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(stored.channel, Some(ReleaseChannel::Stable));
        assert_eq!(stored.hourly_check_seconds, Some(3600));
        assert_eq!(stored.last_hourly_check, Some(3600));
        assert_eq!(generation(home.path()), "2");
    }

    #[test]
    fn only_a_changed_matter_digest_recreates_matter() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.stack_files[1].contents = "listener 1883\n".to_string();
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("matter only");
        assert_eq!(world.recreated_services(), vec!["nemu-matter".to_string()]);
    }

    const COMPOSE_BEFORE_LOG_CAPS: &str = "\
services:
  mosquitto:
    image: example/mosquitto
  postgres:
    image: example/postgres
volumes:
  core-data:
";

    const COMPOSE_WITH_LOG_CAPS: &str = "\
services:
  mosquitto:
    image: example/mosquitto
  postgres:
    image: example/postgres
    logging:
      driver: json-file
volumes:
  core-data:
";

    fn log_caps_release() -> ReleaseManifest {
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.stack_files[0].contents = COMPOSE_WITH_LOG_CAPS.to_string();
        manifest.stack_files[1].contents = "listener 1883\n".to_string();
        manifest
    }

    #[test]
    fn a_service_whose_compose_definition_changed_is_recreated_and_the_rest_are_not() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            COMPOSE_BEFORE_LOG_CAPS,
        )
        .unwrap();
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(9);
        world.created_from_stack_on_disk();
        let host = host_for(signed_with(&log_caps_release(), &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");
        assert_eq!(world.recreated_services(), vec!["postgres".to_string()]);
        assert!(
            world
                .running_definition("postgres")
                .is_some_and(|definition| definition.contains("logging:"))
        );
    }

    #[test]
    fn a_service_still_running_a_definition_the_stack_files_replaced_is_recreated() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            COMPOSE_BEFORE_LOG_CAPS,
        )
        .unwrap();
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(9);
        world.created_from_stack_on_disk();
        fs::write(
            home.path().join("docker-compose.yml"),
            COMPOSE_WITH_LOG_CAPS,
        )
        .unwrap();
        let host = host_for(signed_with(&log_caps_release(), &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install");
        assert_eq!(world.recreated_services(), vec!["postgres".to_string()]);
    }

    #[test]
    fn a_failed_health_gate_puts_back_the_previous_compose_definition() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            COMPOSE_BEFORE_LOG_CAPS,
        )
        .unwrap();
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 200, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(9);
        world.created_from_stack_on_disk();
        let previous = world.running_definition("postgres");
        let mut down = healthy();
        down.postgres_ok = false;
        *world.during.lock().unwrap() = vec![(0, down), (HEALTH_GATE_LIMIT_SECS + 1, healthy())];
        let host = host_for(signed_with(&log_caps_release(), &release_signing_key()));

        let error = run_install(home.path(), &world, &host).expect_err("gate");
        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            COMPOSE_BEFORE_LOG_CAPS
        );
        assert!(previous.is_some());
        assert_eq!(world.running_definition("postgres"), previous);
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
    }

    fn matter_digests(world: &World) -> Vec<String> {
        world
            .recreated
            .lock()
            .expect("recreated")
            .iter()
            .filter(|(service, _)| service == "nemu-matter")
            .map(|(_, digest)| digest.clone())
            .collect()
    }

    #[test]
    fn a_failed_health_gate_restores_the_previous_release_when_it_becomes_healthy() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 200, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut down = healthy();
        down.postgres_ok = false;
        down.mosquitto_ok = false;
        *world.during.lock().unwrap() = vec![(0, down), (HEALTH_GATE_LIMIT_SECS + 1, healthy())];
        let wrote = Arc::new(AtomicBool::new(false));
        let command = home.path().join("volumes/postgres/command-during-gate");
        let wrote_hook = Arc::clone(&wrote);
        let command_hook = command.clone();
        *world.during_hook.lock().unwrap() = Some(Box::new(move |at| {
            if at <= HEALTH_GATE_LIMIT_SECS {
                wrote_hook.store(true, Ordering::SeqCst);
                let _ = fs::write(&command_hook, b"command-from-the-gate");
            }
        }));
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("gate");
        assert_eq!(error, InstallError::HealthGate);
        assert!(wrote.load(Ordering::SeqCst));
        assert!(
            world
                .log
                .lock()
                .unwrap()
                .iter()
                .filter(|line| line.starts_with("health"))
                .all(|line| line.contains("maintenance=true")),
            "commands are refused while the gate holds maintenance"
        );
        assert!(!command.exists(), "a command from the gate is not restored");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("mosquitto/mosquitto.conf")).unwrap(),
            "listener 1883\n"
        );
        assert_eq!(
            fs::read(home.path().join("fetch-matter-roots.sh")).unwrap(),
            b"#!/bin/sh\necho old\n"
        );
        assert!(
            fs::read_to_string(home.path().join("zigbee2mqtt/configuration.yaml"))
                .unwrap()
                .contains("mqtt://old:1883")
        );
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("1")).unwrap(),
            PREVIOUS_UPDATER
        );
        assert!(!home.path().join(BINARY_DIR).join("2").exists());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert!(read_stored(home.path()).services.is_empty());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert!(home.path().join(SNAPSHOT_DIR).is_dir());
        assert_eq!(
            fs::read(home.path().join("history/energy.json")).unwrap(),
            b"history-kept"
        );
        assert_eq!(
            fs::read(home.path().join("volumes/postgres/PG_VERSION")).unwrap(),
            b"16\n"
        );
        let matter = matter_digests(&world);
        assert!(
            matter.iter().any(|applied| applied == &digest(9)),
            "{matter:?}"
        );
        assert_eq!(matter.last().map(String::as_str), Some(digest(3).as_str()));
        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert!(!report.maintenance_mode);
        assert!(report.rollback_snapshot_available);
        assert!(!report.rollback_stuck);
    }

    #[test]
    fn an_adapter_that_was_online_and_is_not_online_again_rolls_back() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 200, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut down = healthy();
        down.zigbee_online = false;
        *world.during.lock().unwrap() = vec![(0, down), (HEALTH_GATE_LIMIT_SECS + 1, healthy())];
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("zigbee");
        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert_eq!(
            matter_digests(&world).last().map(String::as_str),
            Some(digest(3).as_str())
        );
    }

    #[test]
    fn the_next_release_replaces_the_snapshot_instead_of_merging() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        run_install(home.path(), &world, &host).expect("first release");

        let snapshot = home.path().join(SNAPSHOT_DIR);
        fs::write(snapshot.join("postgres/stale-marker"), b"old-snapshot").unwrap();
        fs::remove_file(home.path().join("identity/keypair")).unwrap();
        fs::write(home.path().join("volumes/postgres/PG_VERSION"), b"17\n").unwrap();
        fs::write(home.path().join("volumes/postgres/after-release"), b"new").unwrap();

        let mut next = release_manifest(pinned_services(8), false);
        next.platform_version = "0.4.11".to_string();
        let host = host_for(signed_with(&next, &release_signing_key()));
        run_install(home.path(), &world, &host).expect("second release");

        let snapshot = home.path().join(SNAPSHOT_DIR);
        assert!(
            !snapshot.join("postgres/stale-marker").exists(),
            "the previous snapshot is replaced"
        );
        assert!(
            !snapshot.join("identity/keypair").exists(),
            "a file removed from the Home is not kept in the new snapshot"
        );
        assert_eq!(
            fs::read(snapshot.join("postgres/PG_VERSION")).unwrap(),
            b"17\n"
        );
        assert_eq!(
            fs::read(snapshot.join("postgres/after-release")).unwrap(),
            b"new"
        );
    }

    fn digest_count(world: &World, service: &str, digest: &str) -> usize {
        world
            .recreated
            .lock()
            .expect("recreated")
            .iter()
            .filter(|(name, applied)| name == service && applied == digest)
            .count()
    }

    #[test]
    fn an_owner_rolls_back_one_release_and_a_second_rollback_is_unavailable() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        run_install(home.path(), &world, &host).expect("install");
        assert_eq!(generation(home.path()), "2");

        run_rollback(home.path(), &world, &host).expect("rollback");

        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("1")).unwrap(),
            PREVIOUS_UPDATER
        );
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("mosquitto/mosquitto.conf")).unwrap(),
            "listener 1883\n"
        );
        assert_eq!(
            fs::read(home.path().join("fetch-matter-roots.sh")).unwrap(),
            b"#!/bin/sh\necho old\n"
        );
        assert!(
            fs::read_to_string(home.path().join("zigbee2mqtt/configuration.yaml"))
                .unwrap()
                .contains("mqtt://old:1883")
        );
        let stored = read_stored(home.path());
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.9"));
        assert_eq!(stored.channel, Some(ReleaseChannel::Stable));
        assert_eq!(stored.hourly_check_seconds, Some(7200));
        assert!(stored.services.is_empty());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert!(home.path().join(SNAPSHOT_DIR).is_dir());
        assert_eq!(
            matter_digests(&world).last().map(String::as_str),
            Some(digest(3).as_str())
        );
        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert!(!report.maintenance_mode);
        assert!(report.rollback_snapshot_available);
        assert!(!report.rollback_stuck);
        assert!(!report.newer_release_available);
        assert_eq!(
            read_stored(home.path())
                .declined_platform_version
                .as_deref(),
            Some("0.4.10")
        );
        let snapshot_release = fs::read_to_string(
            home.path()
                .join(SNAPSHOT_DIR)
                .join("installed-release.json"),
        )
        .unwrap();
        assert!(
            !snapshot_release.contains("declinedPlatformVersion"),
            "{snapshot_release}"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("updater/declined-platform-version")).unwrap(),
            "0.4.10\n"
        );
        assert_eq!(
            run_install(home.path(), &world, &host).expect_err("declined"),
            InstallError::NotEligible
        );

        let again = run_rollback(home.path(), &world, &host).expect_err("one step");
        assert_eq!(again, crate::rollback::RollbackError::AlreadyRolledBack);
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert!(home.path().join(SNAPSHOT_DIR).is_dir());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
    }

    #[test]
    fn a_rollback_that_will_not_stay_healthy_retries_without_reapplying() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        run_install(home.path(), &world, &host).expect("install");
        let mut down = healthy();
        down.answered = false;
        *world.during.lock().unwrap() = vec![(0, down)];
        let applied = digest_count(&world, "nemu-matter", &digest(9));

        let error = run_rollback(home.path(), &world, &host).expect_err("unhealthy");
        assert_eq!(error, crate::rollback::RollbackError::Unhealthy);
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("1")).unwrap(),
            PREVIOUS_UPDATER
        );
        assert!(home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert!(report.rollback_stuck);
        assert!(report.maintenance_mode);

        assert_eq!(
            run_hourly(home.path(), &world, &host),
            Err(InstallError::Unavailable(
                "rollback failed: the previous Release did not stay healthy".to_string()
            ))
        );
        assert_eq!(digest_count(&world, "nemu-matter", &digest(9)), applied);
        assert_eq!(generation(home.path()), "1");
        assert!(home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            run_install(home.path(), &world, &host).expect_err("held"),
            InstallError::InMaintenance
        );
        assert!(!home.path().join(BINARY_DIR).join("3").exists());
    }

    #[test]
    fn a_rollback_without_a_snapshot_returns_restore_failed_and_leaves_the_release() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        run_install(home.path(), &world, &host).expect("install");
        let applied = world.recreated.lock().unwrap().len();
        fs::remove_dir_all(home.path().join(SNAPSHOT_DIR)).unwrap();

        let error = run_rollback(home.path(), &world, &host).expect_err("missing snapshot");
        assert!(matches!(
            error,
            crate::rollback::RollbackError::RestoreFailed(_)
        ));
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read(home.path().join(BINARY_DIR).join("2")).unwrap(),
            AMD64_UPDATER
        );
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        let report = status(
            home.path(),
            &host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap();
        assert!(!report.rollback_stuck);
        assert!(!report.maintenance_mode);

        assert!(!run_hourly(home.path(), &world, &host).unwrap());
        assert_eq!(world.recreated.lock().unwrap().len(), applied);
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            release_manifest(pinned_services(9), false).stack_files[0].contents
        );
        assert_eq!(
            run_install(home.path(), &world, &host).expect_err("already installed"),
            InstallError::NotEligible
        );
    }

    #[test]
    fn restoring_the_snapshot_again_keeps_the_declined_platform_version() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        run_install(home.path(), &world, &host).expect("install");
        run_rollback(home.path(), &world, &host).expect("rollback");
        fs::copy(
            home.path()
                .join(SNAPSHOT_DIR)
                .join("installed-release.json"),
            installed_release_path(home.path()),
        )
        .unwrap();
        fs::write(home.path().join("updater/rollback-stuck"), b"1\n").unwrap();

        run_rollback(home.path(), &world, &host).expect("restore again");

        let stored = read_stored(home.path());
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.9"));
        assert_eq!(stored.declined_platform_version.as_deref(), Some("0.4.10"));
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
    }

    #[test]
    fn a_failed_resume_after_the_snapshot_restores_the_previous_release() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world.resume_failures.store(1, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("resume");
        assert_eq!(
            error,
            InstallError::Unavailable("resume failed".to_string())
        );
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn a_failed_apply_restores_the_previous_release() {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        world.recreate_failures.store(1, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));

        let error = run_install(home.path(), &world, &host).expect_err("apply");
        assert_eq!(
            error,
            InstallError::Unavailable("recreate failed".to_string())
        );
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(BINARY_DIR).join("2").exists());
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
    }

    #[test]
    fn a_failed_health_gate_does_not_replace_the_wrapper() {
        let home = TempHome::new();
        seed_home(home.path());
        let current = release_signing_key();
        place_first_wrapper(home.path(), &current);
        let placed = fs::read(home.path().join(CURRENT_PIN)).unwrap();
        let world = World::new(home.path());
        world
            .horizon
            .store(HEALTH_GATE_LIMIT_SECS + 50, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        let mut down = healthy();
        down.postgres_ok = false;
        down.mosquitto_ok = false;
        *world.during.lock().unwrap() = vec![(0, down)];
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.next_pin = Some(encoded_pin(&next_signing_key()));
        let host = host_for(signed_with(&manifest, &current));

        let error = run_install_with(home.path(), &world, &host, &current).expect_err("gate");

        assert_eq!(error, InstallError::HealthGate);
        assert_eq!(fs::read(home.path().join(CURRENT_PIN)).unwrap(), placed);
        assert!(!home.path().join(PREVIOUS_WRAPPER).exists());
        assert_eq!(generation(home.path()), "1");
        assert!(!home.path().join(BINARY_DIR).join("2").exists());
    }

    #[test]
    fn the_home_installs_the_next_wrapper_pin_after_the_gate_and_keeps_the_previous() {
        let home = TempHome::new();
        seed_home(home.path());
        let current = release_signing_key();
        let next = next_signing_key();
        place_first_wrapper(home.path(), &current);
        let placed = fs::read(home.path().join(CURRENT_PIN)).unwrap();
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.next_pin = Some(encoded_pin(&next));
        let host = host_for(signed_with(&manifest, &current));

        run_install_with(home.path(), &world, &host, &current).expect("rotate");

        assert_eq!(load_release_key(home.path()), Some(next.verifying_key()));
        assert_eq!(
            fs::read(home.path().join(PREVIOUS_WRAPPER)).unwrap(),
            placed
        );
        assert_eq!(generation(home.path()), "2");
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());

        let mut later = release_manifest(pinned_services(8), false);
        later.platform_version = "0.4.11".to_string();
        let later_host = host_for(signed_with(&later, &next));
        run_install_with(home.path(), &world, &later_host, &current).expect("new key");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.11")
        );
        let compose = fs::read(home.path().join("docker-compose.yml")).unwrap();
        let snapshot = fs::read(
            home.path()
                .join(SNAPSHOT_DIR)
                .join("identity/controller-id"),
        )
        .unwrap();

        let mut rejected = release_manifest(pinned_services(7), false);
        rejected.platform_version = "0.4.12".to_string();
        rejected.stack_files[0].contents = "name: replaced\n".to_string();
        let rejected_host = host_for(signed_with(&rejected, &current));
        let error =
            run_install_with(home.path(), &world, &rejected_host, &current).expect_err("old key");
        assert_eq!(error, InstallError::Rejected);
        assert_eq!(
            fs::read(home.path().join("docker-compose.yml")).unwrap(),
            compose
        );
        assert_eq!(
            fs::read(
                home.path()
                    .join(SNAPSHOT_DIR)
                    .join("identity/controller-id")
            )
            .unwrap(),
            snapshot
        );
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.11")
        );
        assert_eq!(load_release_key(home.path()), Some(next.verifying_key()));
    }

    #[test]
    fn a_manifest_signed_only_by_a_key_the_wrapper_does_not_pin_is_rejected_before_any_change() {
        let home = TempHome::new();
        seed_home(home.path());
        place_first_wrapper(home.path(), &release_signing_key());
        let pin_before = fs::read(home.path().join(CURRENT_PIN)).unwrap();
        let compose_before = fs::read(home.path().join("docker-compose.yml")).unwrap();
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &other_signing_key(),
        ));

        let error = run_install_with(home.path(), &world, &host, &other_signing_key())
            .expect_err("unpinned key");

        assert_eq!(error, InstallError::Rejected);
        assert!(!home.path().join(SNAPSHOT_DIR).exists());
        assert!(!home.path().join(MAINTENANCE_FILE).is_file());
        assert_eq!(
            fs::read(home.path().join("docker-compose.yml")).unwrap(),
            compose_before
        );
        assert_eq!(fs::read(home.path().join(CURRENT_PIN)).unwrap(), pin_before);
        assert!(!home.path().join(PREVIOUS_WRAPPER).exists());
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.9")
        );
        assert!(world.recreated_services().is_empty());
    }

    #[test]
    fn the_first_wrapper_is_trusted_because_the_home_already_has_its_pin() {
        let home = TempHome::new();
        seed_home(home.path());
        let first = release_signing_key();
        place_first_wrapper(home.path(), &first);
        let placed = fs::read(home.path().join(CURRENT_PIN)).unwrap();
        assert!(!home.path().join(PREVIOUS_WRAPPER).exists());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &first,
        ));

        run_install_with(home.path(), &world, &host, &other_signing_key()).expect("placed pin");

        assert_eq!(fs::read(home.path().join(CURRENT_PIN)).unwrap(), placed);
        assert!(!home.path().join(PREVIOUS_WRAPPER).exists());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert_eq!(load_release_key(home.path()), Some(first.verifying_key()));
    }

    #[test]
    fn a_release_does_not_mint_the_first_wrapper() {
        let home = TempHome::new();
        seed_home(home.path());
        assert!(!home.path().join(CURRENT_PIN).exists());
        let mut manifest = release_manifest(pinned_services(9), false);
        manifest.next_pin = Some(encoded_pin(&next_signing_key()));
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        let host = host_for(signed_with(&manifest, &release_signing_key()));

        run_install(home.path(), &world, &host).expect("install without a wrapper");

        assert!(!home.path().join(CURRENT_PIN).exists());
        assert!(!home.path().join(PREVIOUS_WRAPPER).exists());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
    }

    fn versioned(version: &str, matter: u8) -> ReleaseManifest {
        ReleaseManifest {
            platform_version: version.to_string(),
            ..release_manifest(pinned_services(matter), false)
        }
    }

    fn published(manifest: &ReleaseManifest) -> FakeHost {
        host_for(signed_with(manifest, &release_signing_key()))
    }

    fn offered(home: &Path, host: &FakeHost) -> bool {
        status(
            home,
            host,
            Some(&release_signing_key().verifying_key()),
            UpdaterArch::Amd64,
        )
        .unwrap()
        .newer_release_available
    }

    fn assert_skipped(home: &Path, world: &World, host: &FakeHost) {
        assert!(!offered(home, host));
        assert_eq!(
            run_install(home, world, host).expect_err("skipped"),
            InstallError::NotEligible
        );
        world.now.fetch_add(10_000, Ordering::SeqCst);
        world.horizon.fetch_add(10_000, Ordering::SeqCst);
        assert!(!run_hourly(home, world, host).unwrap());
    }

    fn seeded_home() -> (TempHome, World) {
        let home = TempHome::new();
        seed_home(home.path());
        let world = World::new(home.path());
        *world.services.lock().unwrap() = running_like_release(3);
        (home, world)
    }

    fn declined_home(manifest: &ReleaseManifest) -> (TempHome, World) {
        let (home, world) = seeded_home();
        let host = published(manifest);
        run_install(home.path(), &world, &host).expect("install");
        run_rollback(home.path(), &world, &host).expect("rollback");
        (home, world)
    }

    #[test]
    fn a_promotion_installs_over_its_candidate_and_a_hotfix_does_not() {
        let (home, world) = seeded_home();
        for (version, matter) in [("0.4.10-canary.9", 8), ("0.4.10-canary.10", 9)] {
            let host = published(&versioned(version, matter));
            run_install(home.path(), &world, &host).expect(version);
        }
        let mut hotfix = versioned("0.4.11", 10);
        hotfix.hotfix = true;
        assert_skipped(home.path(), &world, &published(&hotfix));

        run_install(home.path(), &world, &published(&versioned("0.4.10", 9))).expect("promoted");
        run_install(home.path(), &world, &published(&hotfix)).expect("plain Home");
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.11")
        );
    }

    #[test]
    fn a_declined_candidates_promoted_build_is_skipped_and_a_different_build_installs() {
        let candidate = versioned("0.4.10-canary.1", 9);
        let (home, world) = declined_home(&candidate);

        let mut promoted = versioned("0.4.10", 9);
        promoted.release_notes = Some("notes".to_string());
        promoted.services.reverse();
        promoted.stack_files.reverse();
        promoted.migrations.reverse();
        promoted.updater.arm64 = BASE64.encode(b"another arm64 build");
        assert_skipped(home.path(), &world, &published(&promoted));

        for _ in 0..2 {
            fs::copy(
                home.path()
                    .join(SNAPSHOT_DIR)
                    .join("installed-release.json"),
                installed_release_path(home.path()),
            )
            .unwrap();
            fs::write(home.path().join("updater/rollback-stuck"), b"1\n").unwrap();
            run_rollback(home.path(), &world, &published(&promoted)).expect("restore again");
            assert_skipped(home.path(), &world, &published(&promoted));
        }

        assert_skipped(home.path(), &world, &published(&candidate));
        let recut = published(&versioned("0.4.10-canary.1", 7));
        assert_skipped(home.path(), &world, &recut);

        run_install(home.path(), &world, &published(&versioned("0.4.10", 10))).expect("new build");
    }

    #[test]
    fn each_part_of_a_build_distinguishes_it_from_a_declined_one() {
        type Change = fn(&mut ReleaseManifest);
        let changes: [Change; 4] = [
            |m| m.services[0].digest = digest(0x55),
            |m| m.stack_files[1].contents.push_str("# changed\n"),
            |m| m.migrations.clear(),
            |m| m.updater.amd64 = BASE64.encode(b"another amd64 build"),
        ];
        let (home, _world) = declined_home(&versioned("0.4.10-canary.1", 9));
        for (index, change) in changes.iter().enumerate() {
            let mut manifest = versioned("0.4.10", 9);
            assert!(!offered(home.path(), &published(&manifest)));
            change(&mut manifest);
            assert!(offered(home.path(), &published(&manifest)), "{index}");
        }
    }

    #[test]
    fn an_earlier_declined_build_stays_declined_after_another_rollback() {
        let (home, world) = declined_home(&versioned("0.4.10-canary.1", 9));
        let second = published(&versioned("0.4.10-canary.2", 10));
        run_install(home.path(), &world, &second).expect("second");
        run_rollback(home.path(), &world, &second).expect("rollback");

        assert_skipped(home.path(), &world, &published(&versioned("0.4.11", 9)));
        assert_skipped(home.path(), &world, &published(&versioned("0.4.11", 10)));
        assert!(offered(home.path(), &published(&versioned("0.4.11", 11))));
    }

    #[test]
    fn a_declined_record_without_a_build_still_skips_by_version_only() {
        let (home, world) = declined_home(&versioned("0.4.10", 9));
        fs::remove_file(home.path().join("updater/declined-builds")).unwrap();

        assert_skipped(home.path(), &world, &published(&versioned("0.4.10", 9)));
        assert!(offered(home.path(), &published(&versioned("0.4.11", 9))));
    }
}
