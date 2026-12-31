use std::path::Path;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::build_identity::decline_build;
use crate::files::{self, failed};
use crate::install::{
    self, BINARY_DIR, DATA_SERVICES, GENERATION_FILE, GateRequirements, ImagePull, InstallEnv,
    MATTER_TRUST_ROOT_SCRIPT, RunningService, SNAPSHOT_DIR, SNAPSHOT_TREES, STACK_FILES,
};
use crate::update::{self, Meter, RollbackReason, UpdateKind, UpdateResult, UpdateStep};
use crate::{
    HostBinary, HostJob, HostLock, StoredRelease, installed_release_path, read_stored_release,
    write_stored_release,
};

const STUCK_FILE: &str = "updater/rollback-stuck";
const DECLINED_FILE: &str = "updater/declined-platform-version";
const CONSUMED_FILE: &str = "consumed";
const RUNTIME_FILE: &str = "runtime.json";
const RELEASE_COPY: &str = "installed-release.json";
const PREVIOUS_UPDATER: &str = "previous-updater";
const STACK_COPY: &str = "stack";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum RollbackError {
    #[error("the last Release was already rolled back")]
    AlreadyRolledBack,
    #[error("the home is already in maintenance")]
    InMaintenance,
    #[error("the snapshot could not be restored: {0}")]
    RestoreFailed(String),
    #[error("the previous Release did not stay healthy")]
    Unhealthy,
    #[error("{0}")]
    Unavailable(String),
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRuntime {
    generation: u64,
    zigbee_required: bool,
    matter_required: bool,
    services: Vec<SnapshotService>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotService {
    service: String,
    digest: String,
}

pub fn rollback_stuck(controller_dir: &Path) -> bool {
    controller_dir.join(STUCK_FILE).is_file()
}

pub(crate) fn recover(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<bool, RollbackError> {
    if !rollback_stuck(controller_dir) && update::record(controller_dir).is_none() {
        return Ok(false);
    }
    let _host = lock(controller_dir)?;
    finish_cut_off_update(controller_dir, env)
}

fn lock(controller_dir: &Path) -> Result<HostLock, RollbackError> {
    HostLock::acquire(controller_dir, HostJob::Update)
        .map_err(|error| RollbackError::Unavailable(error.to_string()))
}

fn finish_cut_off_update(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
) -> Result<bool, RollbackError> {
    if rollback_stuck(controller_dir) {
        return finish_restore(controller_dir, env).map(|()| true);
    }
    let Some(left) = update::record(controller_dir) else {
        return Ok(false);
    };
    if !install::maintenance_mode(controller_dir) {
        update::close(controller_dir).map_err(RollbackError::Unavailable)?;
        return Ok(false);
    }
    let installing = left.kind == UpdateKind::Install;
    let committed = left
        .target_platform_version
        .filter(|target| installing && installed_version(controller_dir).as_ref() == Some(target));
    match update::last_result(controller_dir) {
        Some(UpdateResult::Installed { .. } | UpdateResult::RolledBack { .. }) => {}
        _ if let Some(version) = &committed => update::installed(controller_dir, version),
        _ if installing && left.step == UpdateStep::Preparing => {
            env.runtime.resume().map_err(RollbackError::Unavailable)?;
            install::clear_snapshot(controller_dir).map_err(RollbackError::Unavailable)?;
            update::abandoned(controller_dir, None);
        }
        _ if snapshot_consumed(controller_dir) => update::rolled_back(controller_dir),
        _ => {
            if installing {
                update::switch_to_rollback(controller_dir, None);
            }
            return finish_restore(controller_dir, env).map(|()| true);
        }
    }
    update::close(controller_dir).map_err(RollbackError::Unavailable)?;
    Ok(true)
}

pub fn rollback(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), RollbackError> {
    let _host = lock(controller_dir)?;
    if finish_cut_off_update(controller_dir, env)? {
        return Ok(());
    }
    if install::maintenance_mode(controller_dir) {
        return Err(RollbackError::InMaintenance);
    }
    if !install::snapshot_kept(controller_dir) {
        return Err(no_snapshot(controller_dir));
    }
    if snapshot_consumed(controller_dir) {
        return Err(RollbackError::AlreadyRolledBack);
    }
    begin_rollback(controller_dir, env)
        .and_then(|()| install::set_maintenance_flag(controller_dir, true))
        .map_err(|error| {
            let _ = update::close(controller_dir);
            RollbackError::Unavailable(error)
        })?;
    finish_restore(controller_dir, env)
}

fn no_snapshot(controller_dir: &Path) -> RollbackError {
    RollbackError::RestoreFailed(format!(
        "there is no snapshot at {}",
        controller_dir.join(SNAPSHOT_DIR).display()
    ))
}

fn installed_version(controller_dir: &Path) -> Option<String> {
    read_stored_release(controller_dir)
        .ok()
        .flatten()
        .and_then(|stored| stored.platform_version)
}

fn begin_rollback(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), String> {
    let target = snapshot_release(&controller_dir.join(SNAPSHOT_DIR))
        .ok()
        .and_then(|stored| stored.platform_version);
    update::begin_rollback(
        controller_dir,
        target,
        installed_version(controller_dir),
        env.clock.now(),
        RollbackReason::OwnerRequested,
    )
}

pub(crate) fn restore_after_failed_install(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    reason: RollbackReason,
) -> Result<(), RollbackError> {
    update::switch_to_rollback(controller_dir, Some(reason));
    if snapshot_consumed(controller_dir) {
        enter_stuck(controller_dir);
        return Err(RollbackError::AlreadyRolledBack);
    }
    finish_restore(controller_dir, env)
}

pub(crate) fn capture(
    controller_dir: &Path,
    snapshot_root: &Path,
    running: &[RunningService],
    zigbee_required: bool,
    matter_required: bool,
    generation: u64,
) -> Result<(), String> {
    files::copy(
        &installed_release_path(controller_dir),
        &snapshot_root.join(RELEASE_COPY),
    )?;
    let runtime = SnapshotRuntime {
        generation,
        zigbee_required,
        matter_required,
        services: running
            .iter()
            .map(|service| SnapshotService {
                service: service.service.clone(),
                digest: service.digest.clone(),
            })
            .collect(),
    };
    let bytes = serde_json::to_vec_pretty(&runtime).map_err(|error| error.to_string())?;
    files::write(&snapshot_root.join(RUNTIME_FILE), bytes)
}

fn finish_restore(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), RollbackError> {
    if let Err(error) = restore_previous(controller_dir, env) {
        enter_stuck(controller_dir);
        return Err(error);
    }
    clear_stuck(controller_dir).map_err(RollbackError::Unavailable)?;
    update::rolled_back(controller_dir);
    update::close(controller_dir).map_err(RollbackError::Unavailable)
}

fn restore_previous(controller_dir: &Path, env: &InstallEnv<'_>) -> Result<(), RollbackError> {
    let root = controller_dir.join(SNAPSHOT_DIR);
    if !root.is_dir() {
        return Err(no_snapshot(controller_dir));
    }
    let runtime: SnapshotRuntime =
        read_json(&root.join(RUNTIME_FILE)).map_err(RollbackError::RestoreFailed)?;
    let previous = snapshot_release(&root).map_err(RollbackError::RestoreFailed)?;
    let restored_bytes = SNAPSHOT_TREES
        .iter()
        .map(|(_, snap_rel)| install::tree_size(&root.join(snap_rel)))
        .sum();
    let mut rolling_back = update::enter(controller_dir, UpdateStep::RollingBack, restored_bytes);
    env.runtime
        .stop(&DATA_SERVICES)
        .map_err(RollbackError::Unavailable)?;
    let replaced_binaries =
        restore_files(controller_dir, &root, &runtime, previous, &mut rolling_back).map_err(
            |error| {
                let _ = env.runtime.start(&DATA_SERVICES);
                RollbackError::RestoreFailed(error)
            },
        )?;
    recreate_previous(env, &runtime)?;
    for binary in replaced_binaries {
        env.runtime
            .restart_host_binary(binary)
            .map_err(RollbackError::Unavailable)?;
    }
    let gate = GateRequirements {
        zigbee: runtime.zigbee_required,
        matter: runtime.matter_required,
        log_reader: false,
    };
    install::wait_for_health(controller_dir, env, gate).map_err(|_| RollbackError::Unhealthy)?;
    files::sync();
    files::write(&root.join(CONSUMED_FILE), b"1\n").map_err(RollbackError::RestoreFailed)
}

fn restore_files(
    controller_dir: &Path,
    snapshot_root: &Path,
    runtime: &SnapshotRuntime,
    previous: StoredRelease,
    meter: &mut Meter<'_>,
) -> Result<Vec<HostBinary>, String> {
    for (live_rel, snap_rel) in SNAPSHOT_TREES {
        let to = controller_dir.join(live_rel);
        if to.is_dir() {
            std::fs::remove_dir_all(&to).map_err(failed("remove", &to))?;
        } else if to.exists() {
            std::fs::remove_file(&to).map_err(failed("remove", &to))?;
        }
        install::copy_tree(&snapshot_root.join(snap_rel), &to, meter)?;
    }
    restore_stack(controller_dir, snapshot_root)?;
    restore_release_file(controller_dir, previous)?;
    restore_binary(controller_dir, snapshot_root, runtime.generation)?;
    let mut replaced = Vec::new();
    for binary in HostBinary::ALL {
        if restore_host_binary(controller_dir, snapshot_root, binary)? {
            replaced.push(binary);
        }
    }
    Ok(replaced)
}

fn restore_host_binary(
    controller_dir: &Path,
    snapshot_root: &Path,
    binary: HostBinary,
) -> Result<bool, String> {
    let previous = snapshot_root.join(binary.previous());
    if !previous.is_file() {
        return Ok(false);
    }
    let bytes = std::fs::read(&previous).map_err(failed("read", &previous))?;
    binary.place(controller_dir, &bytes)
}

fn restore_stack(controller_dir: &Path, snapshot_root: &Path) -> Result<(), String> {
    for path in STACK_FILES.into_iter().chain([MATTER_TRUST_ROOT_SCRIPT]) {
        let from = snapshot_root.join(STACK_COPY).join(path);
        let to = controller_dir.join(path);
        if from.is_file() {
            files::copy(&from, &to)?;
        } else if to.exists() {
            std::fs::remove_file(&to).map_err(failed("remove", &to))?;
        }
    }
    Ok(())
}

fn restore_release_file(controller_dir: &Path, mut previous: StoredRelease) -> Result<(), String> {
    let stored = read_stored_release(controller_dir).map_err(|error| error.to_string())?;
    if let Some(rolled_back) =
        stored.filter(|stored| stored.platform_version != previous.platform_version)
        && let Some(version) = rolled_back
            .platform_version
            .filter(|version| !version.trim().is_empty())
    {
        files::write(&controller_dir.join(DECLINED_FILE), format!("{version}\n"))?;
        if let Some(build) = rolled_back.build_identity {
            decline_build(controller_dir, &build)?;
        }
    }
    if let Some(version) = read_declined_version(controller_dir) {
        previous.declined_platform_version = Some(version);
    }
    write_stored_release(controller_dir, &previous).map_err(|error| error.to_string())
}

fn snapshot_release(snapshot_root: &Path) -> Result<StoredRelease, String> {
    read_json(&snapshot_root.join(RELEASE_COPY))
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let bytes = std::fs::read(path).map_err(failed("read", path))?;
    serde_json::from_slice(&bytes).map_err(|error| failed("read", path)(error.into()))
}

fn read_declined_version(controller_dir: &Path) -> Option<String> {
    let version = std::fs::read_to_string(controller_dir.join(DECLINED_FILE)).ok()?;
    let version = version.trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

fn restore_binary(
    controller_dir: &Path,
    snapshot_root: &Path,
    generation: u64,
) -> Result<(), String> {
    if generation > 0 {
        files::copy(
            &snapshot_root.join(PREVIOUS_UPDATER),
            &controller_dir.join(BINARY_DIR).join(generation.to_string()),
        )?;
    }
    files::write(
        &controller_dir.join(GENERATION_FILE),
        format!("{generation}\n"),
    )
}

fn recreate_previous(env: &InstallEnv<'_>, runtime: &SnapshotRuntime) -> Result<(), RollbackError> {
    for service in &runtime.services {
        env.runtime
            .recreate(&service.service, &service.digest, ImagePull::Missing)
            .map_err(RollbackError::Unavailable)?;
    }
    Ok(())
}

pub(crate) fn snapshot_digests(controller_dir: &Path) -> Vec<String> {
    read_json::<SnapshotRuntime>(&controller_dir.join(SNAPSHOT_DIR).join(RUNTIME_FILE))
        .map(|runtime| runtime.services.into_iter().map(|service| service.digest))
        .map(Iterator::collect)
        .unwrap_or_default()
}

fn snapshot_consumed(controller_dir: &Path) -> bool {
    controller_dir
        .join(SNAPSHOT_DIR)
        .join(CONSUMED_FILE)
        .is_file()
}

fn enter_stuck(controller_dir: &Path) {
    let _ = install::set_maintenance_flag(controller_dir, true);
    let _ = files::write(&controller_dir.join(STUCK_FILE), b"1\n");
    update::stuck(controller_dir);
}

fn clear_stuck(controller_dir: &Path) -> Result<(), String> {
    let path = controller_dir.join(STUCK_FILE);
    if path.exists() {
        std::fs::remove_file(&path).map_err(failed("remove", &path))?;
    }
    Ok(())
}
