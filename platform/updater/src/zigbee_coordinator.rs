use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::files::{self, failed};
use crate::install::{
    ContainerRuntime, ImagePull, ServiceContainer, ZIGBEE_CONFIGURATION, maintenance_mode,
    split_top_level,
};
use crate::{HostJob, HostLock, HostLockError, home_env};

pub const SERIAL_BY_ID: &str = "/dev/serial/by-id";

const SERVICE: &str = "zigbee2mqtt";
const PINNED_DEVICE: &str = "NEMU_ZIGBEE_DEVICE";
const OVERRIDE_FILE: &str = "docker-compose.override.yml";
const MEMORY_FILE: &str = "updater/zigbee-coordinator.json";
const OVERRIDE_HEADER: &str = "\
# The Updater writes and removes this file as the Zigbee coordinator comes and
# goes. To pin a device, set NEMU_ZIGBEE_DEVICE in .env. The Updater leaves a
# file without this header alone.
";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ZigbeeCoordinator {
    Found,
    NotFound,
    Unclear,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attached {
    path: PathBuf,
    kernel_path: PathBuf,
    arrived_nanos: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum Search {
    Found(Attached),
    NotFound,
    Unclear,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Memory {
    coordinator: Option<String>,
    other_devices: BTreeSet<String>,
    given_to_container: Option<Attached>,
}

enum Source {
    SetByHand,
    Pinned(PathBuf),
    ById,
}

struct Observation {
    search: Search,
    memory: Memory,
}

pub fn zigbee_coordinator(controller_dir: &Path, by_id: &Path) -> Option<ZigbeeCoordinator> {
    let observed = observe(controller_dir, by_id).ok().flatten()?;
    Some(match observed.search {
        Search::Found(_) => ZigbeeCoordinator::Found,
        Search::NotFound => ZigbeeCoordinator::NotFound,
        Search::Unclear => ZigbeeCoordinator::Unclear,
    })
}

pub(crate) fn follow_zigbee_coordinator(
    controller_dir: &Path,
    by_id: &Path,
    runtime: &dyn ContainerRuntime,
) -> Result<(), String> {
    if settled(controller_dir, by_id)? {
        return Ok(());
    }
    let _host = match HostLock::try_acquire(controller_dir, HostJob::Restart) {
        Ok(lock) => lock,
        Err(HostLockError::Busy(_)) => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if maintenance_mode(controller_dir) {
        return Ok(());
    }
    let Some(observed) = observe(controller_dir, by_id)? else {
        return Ok(());
    };
    write_memory(controller_dir, &observed.memory)?;
    write_override(controller_dir, &observed.search)?;
    let Search::Found(attached) = observed.search else {
        return Ok(());
    };
    let Some(container) = runtime.container(SERVICE)? else {
        return Ok(());
    };
    let already_given = observed.memory.given_to_container.as_ref() == Some(&attached);
    let started_without_it = !already_given && container.started_at_nanos < attached.arrived_nanos;
    if started_without_it || !maps(&container, &attached) {
        eprintln!(
            "updater: giving Zigbee the coordinator {} at {}",
            attached.path.display(),
            attached.kernel_path.display()
        );
        runtime.recreate(SERVICE, "", ImagePull::Never)?;
    }
    let memory = Memory {
        given_to_container: Some(attached),
        ..observed.memory
    };
    write_memory(controller_dir, &memory)
}

fn maps(container: &ServiceContainer, attached: &Attached) -> bool {
    container
        .devices
        .iter()
        .any(|(host, inside)| *host == attached.path && *inside == attached.kernel_path)
}

fn settled(controller_dir: &Path, by_id: &Path) -> Result<bool, String> {
    let Some(Observation { search, memory }) = observe(controller_dir, by_id)? else {
        return Ok(true);
    };
    let given = match &search {
        Search::Found(attached) => memory.given_to_container.as_ref() == Some(attached),
        Search::NotFound | Search::Unclear => true,
    };
    Ok(given
        && memory == read_memory(controller_dir)
        && override_for(&search) == read_override(controller_dir)?)
}

fn observe(controller_dir: &Path, by_id: &Path) -> Result<Option<Observation>, String> {
    let mut memory = read_memory(controller_dir);
    let search = match source(controller_dir)? {
        Source::SetByHand => return Ok(None),
        Source::Pinned(path) => attached_at(path).map_or(Search::NotFound, Search::Found),
        Source::ById => memory.search(by_id)?,
    };
    if !matches!(search, Search::Found(_)) {
        memory.given_to_container = None;
    }
    Ok(Some(Observation { search, memory }))
}

fn source(controller_dir: &Path) -> Result<Source, String> {
    let written_by_hand =
        read_override(controller_dir)?.is_some_and(|text| !text.starts_with(OVERRIDE_HEADER));
    if written_by_hand || uses_a_network_coordinator(controller_dir) {
        return Ok(Source::SetByHand);
    }
    let pinned = home_env::value(controller_dir, PINNED_DEVICE)
        .map_err(|error| format!("could not read .env: {error}"))?;
    Ok(match pinned {
        Some(path) => Source::Pinned(PathBuf::from(path)),
        None => Source::ById,
    })
}

fn uses_a_network_coordinator(controller_dir: &Path) -> bool {
    let configuration =
        std::fs::read_to_string(controller_dir.join(ZIGBEE_CONFIGURATION)).unwrap_or_default();
    split_top_level(&configuration)
        .iter()
        .filter(|(key, _)| key == "serial")
        .flat_map(|(_, body)| body.lines())
        .filter_map(|line| line.trim().strip_prefix("port:"))
        .any(|port| port.contains("://"))
}

impl Memory {
    fn search(&mut self, by_id: &Path) -> Result<Search, String> {
        let attached = names_in(by_id)?;
        let is_attached =
            |name: &String| attached.contains(name) && attached_at(by_id.join(name)).is_some();
        if !self.coordinator.as_ref().is_some_and(is_attached) {
            self.other_devices.retain(|name| attached.contains(name));
            let mut candidates = attached.difference(&self.other_devices);
            match (candidates.next(), candidates.next()) {
                (Some(only), None) => self.coordinator = Some(only.clone()),
                (None, _) if self.other_devices.is_empty() => return Ok(Search::NotFound),
                _ => return Ok(Search::Unclear),
            }
        }
        let Some(coordinator) = &self.coordinator else {
            return Ok(Search::NotFound);
        };
        self.other_devices = attached
            .iter()
            .filter(|name| *name != coordinator)
            .cloned()
            .collect();
        Ok(attached_at(by_id.join(coordinator)).map_or(Search::NotFound, Search::Found))
    }
}

fn names_in(by_id: &Path) -> Result<BTreeSet<String>, String> {
    let entries = match std::fs::read_dir(by_id) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(failed("read", by_id)(error)),
    };
    Ok(entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| !name.starts_with('.'))
        .collect())
}

fn attached_at(path: PathBuf) -> Option<Attached> {
    let kernel_path = std::fs::canonicalize(&path).ok()?;
    let arrived = std::fs::symlink_metadata(&path).ok()?;
    let arrived_nanos = u64::try_from(arrived.ctime())
        .ok()?
        .saturating_mul(1_000_000_000)
        .saturating_add(u64::try_from(arrived.ctime_nsec()).ok()?);
    Some(Attached {
        path,
        kernel_path,
        arrived_nanos,
    })
}

fn read_memory(controller_dir: &Path) -> Memory {
    std::fs::read(controller_dir.join(MEMORY_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_memory(controller_dir: &Path, memory: &Memory) -> Result<(), String> {
    if *memory == read_memory(controller_dir) {
        return Ok(());
    }
    let bytes = serde_json::to_vec_pretty(memory).map_err(|error| error.to_string())?;
    files::write(&controller_dir.join(MEMORY_FILE), bytes)
}

fn read_override(controller_dir: &Path) -> Result<Option<String>, String> {
    let path = controller_dir.join(OVERRIDE_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(failed("read", &path)(error)),
    }
}

fn write_override(controller_dir: &Path, search: &Search) -> Result<(), String> {
    let wanted = override_for(search);
    if wanted == read_override(controller_dir)? {
        return Ok(());
    }
    let path = controller_dir.join(OVERRIDE_FILE);
    match wanted {
        Some(text) => files::write(&path, text),
        None => std::fs::remove_file(&path).map_err(failed("remove", &path)),
    }
}

fn override_for(search: &Search) -> Option<String> {
    let Search::Found(attached) = search else {
        return None;
    };
    let source = quoted(&attached.path);
    let kernel_path = quoted(&attached.kernel_path);
    Some(format!(
        "{OVERRIDE_HEADER}\
services:
  {SERVICE}:
    devices:
      - source: {source}
        target: {kernel_path}
        permissions: rwm
    environment:
      ZIGBEE2MQTT_CONFIG_SERIAL_PORT: {kernel_path}
    volumes:
      - /run/udev:/run/udev:ro
"
    ))
}

fn quoted(path: &Path) -> String {
    serde_json::Value::from(path.to_string_lossy())
        .to_string()
        .replace('$', "$$")
}

#[cfg(test)]
#[path = "zigbee_coordinator_tests.rs"]
mod tests;
