//! Host adapters for an install outside the test seam.
//!
//! Tests pass fakes into [`crate::install`]. A Controller directory uses these
//! adapters: channel manifests and the release public key are files under that
//! directory, free space is the filesystem, and service recreation goes through
//! the container runtime. Nothing here is sent to Convex.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ed25519_dalek::VerifyingKey;

use crate::ReleaseChannel;
use crate::install::{
    Clock, ContainerRuntime, CoreHealth, FreeSpace, HealthView, ImagePull, InstallEnv,
    InstallError, LOG_READER_BINARY, RunningService, SpaceReport, UpdaterArch, install,
};
use crate::manifest::{ManifestHost, ManifestHostError};

const MANIFEST_DIR: &str = "updater/manifests";
/// Where `nemu-logs.service` listens, unless `NEMU_LOG_READER_SOCKET` says.
const LOG_READER_SOCKET: &str = "run/logs.sock";
const LOG_READER_UNIT: &str = "/etc/systemd/system/nemu-logs.service";

/// Channel manifests read from `updater/manifests/{channel}.json`.
///
/// A missing file is not a Release. Status with no release key still reports
/// nothing newer, whether or not this host has a file.
pub struct DirectoryManifestHost {
    controller_dir: PathBuf,
}

impl DirectoryManifestHost {
    pub fn new(controller_dir: impl Into<PathBuf>) -> Self {
        Self {
            controller_dir: controller_dir.into(),
        }
    }
}

impl ManifestHost for DirectoryManifestHost {
    fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        let path = self
            .controller_dir
            .join(MANIFEST_DIR)
            .join(format!("{}.json", channel.as_str()));
        if !path.is_file() {
            return Ok(None);
        }
        std::fs::read(path)
            .map(Some)
            .map_err(|error| ManifestHostError::Unavailable(error.to_string()))
    }
}

/// Default install host. Manifests are signed, so this host is not trusted.
pub const DEFAULT_RELEASE_BASE_URL: &str = "https://get.nemu.sh";
const MANIFEST_FETCH_SECS: &str = "20";

/// Channel manifests fetched from `{base}/releases/{channel}.json`.
///
/// Each fetched manifest is kept at `updater/manifests/{channel}.json`. When
/// the host cannot be reached, the kept copy is used, so an offline Home still
/// reports what it last saw. A 404 is not a Release. The download goes through
/// `curl` on the host, which the installer requires; the Updater links no TLS
/// stack of its own.
pub struct RemoteManifestHost {
    base_url: String,
    cache: DirectoryManifestHost,
    controller_dir: PathBuf,
}

impl RemoteManifestHost {
    pub fn new(controller_dir: impl Into<PathBuf>, base_url: impl Into<String>) -> Self {
        let controller_dir = controller_dir.into();
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            cache: DirectoryManifestHost::new(controller_dir.clone()),
            controller_dir,
        }
    }

    /// `NEMU_RELEASE_BASE_URL`, or the default install host.
    pub fn from_env(controller_dir: impl Into<PathBuf>) -> Self {
        let base = std::env::var("NEMU_RELEASE_BASE_URL")
            .ok()
            .filter(|url| !url.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_RELEASE_BASE_URL.to_string());
        Self::new(controller_dir, base)
    }

    fn cached_path(&self, channel: ReleaseChannel) -> PathBuf {
        self.controller_dir
            .join(MANIFEST_DIR)
            .join(format!("{}.json", channel.as_str()))
    }
}

impl ManifestHost for RemoteManifestHost {
    fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        let url = format!("{}/releases/{}.json", self.base_url, channel.as_str());
        let cached = self.cached_path(channel);
        let download = cached.with_extension("json.download");
        if let Some(parent) = cached.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| ManifestHostError::Unavailable(error.to_string()))?;
        }
        let output = Command::new("curl")
            .args(["-sS", "-L", "--max-time", MANIFEST_FETCH_SECS, "-o"])
            .arg(&download)
            .args(["-w", "%{http_code}"])
            .arg(&url)
            .output();
        let code = match &output {
            Ok(output) if output.status.success() => {
                String::from_utf8_lossy(&output.stdout).trim().to_string()
            }
            _ => String::new(),
        };
        match code.as_str() {
            "200" => {
                std::fs::rename(&download, &cached)
                    .map_err(|error| ManifestHostError::Unavailable(error.to_string()))?;
                std::fs::read(&cached)
                    .map(Some)
                    .map_err(|error| ManifestHostError::Unavailable(error.to_string()))
            }
            "404" => {
                let _ = std::fs::remove_file(&download);
                Ok(None)
            }
            _ => {
                let _ = std::fs::remove_file(&download);
                match self.cache.fetch(channel)? {
                    Some(bytes) => Ok(Some(bytes)),
                    None => Err(ManifestHostError::Unavailable(format!(
                        "could not fetch {url}"
                    ))),
                }
            }
        }
    }
}

/// The release-signing public key the wrapper pins, when the Home has one.
pub fn load_release_key(controller_dir: &Path) -> Option<VerifyingKey> {
    crate::wrapper::load_pin(controller_dir)
}

/// Roll back using the host adapters. The library call is still in-process.
pub fn run_rollback(controller_dir: &Path) -> Result<(), crate::rollback::RollbackError> {
    with_host_env(controller_dir, |env| {
        crate::rollback::rollback(controller_dir, env)
    })
}

/// Install using the host adapters. The library call is still in-process.
pub fn run_install(controller_dir: &Path, confirmed: Option<&str>) -> Result<(), InstallError> {
    with_host_env(controller_dir, |env| {
        install(controller_dir, env, confirmed)
    })
}

/// Switch channel using the host adapters. A newer Release is installed by
/// `install`; an older one is only saved.
pub fn run_switch_channel(
    controller_dir: &Path,
    channel: ReleaseChannel,
) -> Result<crate::ChannelSwitch, crate::ChannelError> {
    with_host_env(controller_dir, |env| {
        crate::switch_channel(controller_dir, channel, env)
    })
}

/// Runs `use_env` with the host adapters: manifests from the install host,
/// the pinned release key, `docker compose`, Core health, and free space.
pub fn with_host_env<T>(controller_dir: &Path, use_env: impl FnOnce(&InstallEnv<'_>) -> T) -> T {
    let manifests = RemoteManifestHost::from_env(controller_dir);
    let release_key = load_release_key(controller_dir);
    let runtime = DockerComposeRuntime::new(controller_dir);
    let health = HttpCoreHealth::from_env(controller_dir);
    let space = PosixFreeSpace::new(controller_dir);
    let clock = SystemClock;
    use_env(&InstallEnv {
        manifests: &manifests,
        release_key: release_key.as_ref(),
        runtime: &runtime,
        health: &health,
        space: &space,
        clock: &clock,
        arch: UpdaterArch::from_host(),
    })
}

/// The host's wall clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0)
    }

    fn wait_until(&self, deadline: u64) -> bool {
        let now = self.now();
        if deadline > now {
            std::thread::sleep(Duration::from_secs(deadline - now));
        }
        true
    }
}

struct PosixFreeSpace {
    path: PathBuf,
}

impl PosixFreeSpace {
    fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

impl FreeSpace for PosixFreeSpace {
    fn report(&self) -> Result<SpaceReport, String> {
        let bytes = std::os::unix::ffi::OsStrExt::as_bytes(self.path.as_os_str());
        let path = std::ffi::CString::new(bytes).map_err(|error| error.to_string())?;
        // SAFETY: `statvfs` is a plain C struct of integers, so all-zero bytes are a valid value.
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        // SAFETY: `path` is a NUL-terminated C string that outlives the call, and `stat` is a
        // valid, writable `statvfs`.
        let rc = unsafe { libc::statvfs(path.as_ptr(), &mut stat) };
        if rc != 0 {
            return Err(format!(
                "could not read free space: {}",
                std::io::Error::last_os_error()
            ));
        }
        let unit = stat.f_frsize as u64;
        Ok(SpaceReport {
            filesystem_total_bytes: (stat.f_blocks as u64).saturating_mul(unit),
            free_bytes: (stat.f_bavail as u64).saturating_mul(unit),
        })
    }
}

/// Core's health endpoint, and the Log reader's socket beside it.
pub struct HttpCoreHealth {
    url: String,
    log_reader_socket: PathBuf,
}

impl HttpCoreHealth {
    pub fn from_env(controller_dir: &Path) -> Self {
        let url = std::env::var("NEMU_HEALTH_URL")
            .ok()
            .filter(|url| !url.is_empty())
            .unwrap_or_else(|| "http://127.0.0.1:6368/api/health".to_string());
        let log_reader_socket = std::env::var_os("NEMU_LOG_READER_SOCKET")
            .filter(|socket| !socket.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| controller_dir.join(LOG_READER_SOCKET));
        Self {
            url,
            log_reader_socket,
        }
    }

    fn fetch(&self) -> HealthView {
        let view = http_get(&self.url)
            .and_then(|body| parse_health(&body))
            .unwrap_or_else(unanswered);
        HealthView {
            log_reader_answers: log_reader_answers(&self.log_reader_socket),
            ..view
        }
    }
}

impl CoreHealth for HttpCoreHealth {
    fn before_install(&self) -> HealthView {
        self.fetch()
    }

    fn during_gate(&self, _at_seconds: u64) -> HealthView {
        self.fetch()
    }
}

fn unanswered() -> HealthView {
    HealthView {
        answered: false,
        postgres_ok: false,
        mosquitto_ok: false,
        zigbee_online: false,
        matter_online: false,
        internet_reachable: false,
        convex_reachable: false,
        devices_online: false,
        log_reader_answers: false,
    }
}

fn parse_health(body: &str) -> Option<HealthView> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let flag = |name: &str| {
        value
            .get(name)
            .and_then(|item| item.as_bool())
            .unwrap_or(false)
    };
    Some(HealthView {
        answered: true,
        postgres_ok: flag("db"),
        mosquitto_ok: flag("mqtt"),
        zigbee_online: flag("zigbee"),
        matter_online: flag("matter"),
        internet_reachable: flag("internet"),
        convex_reachable: flag("convex"),
        devices_online: false,
        log_reader_answers: false,
    })
}

fn http_get(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?;
    let (hostport, path) = rest.split_once('/').unwrap_or((rest, ""));
    let path = format!("/{path}");
    let (host, port) = match hostport.split_once(':') {
        Some((host, port)) => (host, port.parse().ok()?),
        None => (hostport, 80),
    };
    let mut stream = TcpStream::connect_timeout(
        &format!("{host}:{port}").parse().ok()?,
        Duration::from_secs(2),
    )
    .ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .ok()?;
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    if !head.contains(" 200 ")
        && !head.starts_with("HTTP/1.1 200")
        && !head.starts_with("HTTP/1.0 200")
    {
        return None;
    }
    Some(body.to_string())
}

/// `docker compose` in the Controller directory.
pub struct DockerComposeRuntime {
    dir: PathBuf,
}

impl DockerComposeRuntime {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn compose(&self, args: &[&str]) -> Result<(), String> {
        let output = Command::new("docker")
            .arg("compose")
            .args(args)
            .current_dir(&self.dir)
            .output()
            .map_err(|error| format!("container runtime is unavailable: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "container runtime is unavailable: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }
}

impl ContainerRuntime for DockerComposeRuntime {
    fn services(&self) -> Result<Vec<RunningService>, String> {
        let compose =
            std::fs::read_to_string(self.dir.join("docker-compose.yml")).unwrap_or_default();
        let output = Command::new("docker")
            .args(["compose", "ps", "--all", "--format", "json"])
            .current_dir(&self.dir)
            .output()
            .map_err(|error| format!("container runtime is unavailable: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "container runtime is unavailable: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut services = Vec::new();
        for row in compose_ps_rows(&text) {
            let Some(service) = row.get("Service").and_then(|value| value.as_str()) else {
                continue;
            };
            if !crate::RELEASE_SERVICES.contains(&service) {
                continue;
            }
            let image = row
                .get("Image")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            let digest = digest_from_reference(image)
                .or_else(|| inspect_digest(image).ok())
                .unwrap_or_default();
            services.push(RunningService {
                service: service.to_string(),
                digest,
                mounted_stack_files: mounted_stack_files(&compose, service),
                definition_hash: row
                    .get("Labels")
                    .and_then(|value| value.as_str())
                    .and_then(config_hash_label),
            });
        }
        Ok(services)
    }

    fn quiesce(&self) -> Result<(), String> {
        self.compose(&[
            "pause",
            "postgres",
            "mosquitto",
            "zigbee2mqtt",
            "nemu-matter",
            "nemu-core",
        ])
    }

    fn resume(&self) -> Result<(), String> {
        self.compose(&[
            "unpause",
            "postgres",
            "mosquitto",
            "zigbee2mqtt",
            "nemu-matter",
            "nemu-core",
        ])
    }

    fn pull(&self, reference: &str) -> Result<(), String> {
        let output = Command::new("docker")
            .args(["pull", "--quiet", reference])
            .output()
            .map_err(|error| format!("container runtime is unavailable: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "could not download {reference}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    fn recreate(&self, service: &str, _digest: &str, pull: ImagePull) -> Result<(), String> {
        self.compose(&recreate_args(service, pull))
    }

    fn definition_hashes(&self) -> Result<Vec<(String, String)>, String> {
        let output = Command::new("docker")
            .args(["compose", "config", "--hash", "*"])
            .current_dir(&self.dir)
            .output()
            .map_err(|error| format!("container runtime is unavailable: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "could not read the stack's service definitions: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(parse_config_hashes(&String::from_utf8_lossy(
            &output.stdout,
        )))
    }

    fn rerun_matter_trust_roots(&self, script: &Path) -> Result<(), String> {
        let output = Command::new("bash")
            .arg(script)
            .current_dir(&self.dir)
            .output()
            .map_err(|error| format!("could not re-run Matter trust roots: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "could not re-run Matter trust roots: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    fn pause(&self, service: &str) -> Result<(), String> {
        self.compose(&["pause", service])
    }

    fn unpause(&self, service: &str) -> Result<(), String> {
        self.compose(&["unpause", service])
    }

    fn stop(&self, services: &[&str]) -> Result<(), String> {
        let mut args = vec!["stop"];
        args.extend_from_slice(services);
        self.compose(&args)
    }

    fn start(&self, services: &[&str]) -> Result<(), String> {
        let mut args = vec!["start"];
        args.extend_from_slice(services);
        self.compose(&args)
    }

    fn restart_log_reader(&self) -> Result<(), String> {
        let failed = |error: String| format!("could not start the Log reader: {error}");
        let written = install_log_reader_unit(Path::new(LOG_READER_UNIT), &self.dir)
            .map_err(|error| failed(error.to_string()))?;
        if written {
            systemctl(&["daemon-reload"]).map_err(failed)?;
        }
        systemctl(&["enable", "nemu-logs.service"]).map_err(failed)?;
        systemctl(&["restart", "nemu-logs.service"]).map_err(failed)
    }
}

fn systemctl(args: &[&str]) -> Result<(), String> {
    let output = Command::new("systemctl")
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Writes `nemu-logs.service` to `unit` as the installer does. `false` when
/// it already says this.
pub(crate) fn install_log_reader_unit(unit: &Path, controller_dir: &Path) -> std::io::Result<bool> {
    let text = format!(
        "[Unit]
Description=Nemu Log reader
Documentation=https://github.com/Zed-Softworks-Official/nemu/blob/master/docs/deployment/install.md
After=docker.service

[Service]
Type=simple
Environment=NEMU_DIR={dir}
ExecStart={binary}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
",
        dir = controller_dir.display(),
        binary = controller_dir.join(LOG_READER_BINARY).display(),
    );
    if std::fs::read_to_string(unit).is_ok_and(|current| current == text) {
        return Ok(false);
    }
    if let Some(parent) = unit.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(unit, text)?;
    Ok(true)
}

/// The Log reader is up when its socket answers anything: an empty request
/// draws a refusal, which is enough.
pub(crate) fn log_reader_answers(socket: &Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(socket) else {
        return false;
    };
    let timeout = Some(Duration::from_secs(2));
    if stream.set_read_timeout(timeout).is_err()
        || stream.set_write_timeout(timeout).is_err()
        || stream.write_all(b"\n").is_err()
    {
        return false;
    }
    let mut reply = String::new();
    BufReader::new(stream)
        .read_line(&mut reply)
        .is_ok_and(|read| read > 0)
}

fn compose_ps_rows(text: &str) -> Vec<serde_json::Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        return serde_json::from_str(trimmed).unwrap_or_default();
    }
    trimmed
        .lines()
        .filter_map(|line| serde_json::from_str(line.trim()).ok())
        .collect()
}

/// The `com.docker.compose.config-hash` label from `docker compose ps`'s
/// comma-joined labels. Other label values may contain commas; this one is
/// hex.
fn config_hash_label(labels: &str) -> Option<String> {
    labels
        .split(',')
        .find_map(|label| label.strip_prefix("com.docker.compose.config-hash="))
        .map(|hash| hash.trim().to_string())
        .filter(|hash| !hash.is_empty())
}

/// `docker compose config --hash '*'` prints one `service hash` per line,
/// the same hash compose labels a container with when it creates it.
fn parse_config_hashes(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let (service, hash) = line.trim().split_once(' ')?;
            Some((service.to_string(), hash.trim().to_string()))
        })
        .collect()
}

fn recreate_args(service: &str, pull: ImagePull) -> [&str; 7] {
    let policy = match pull {
        ImagePull::Never => "never",
        ImagePull::Missing => "missing",
    };
    [
        "up",
        "-d",
        "--no-deps",
        "--force-recreate",
        "--pull",
        policy,
        service,
    ]
}

fn digest_from_reference(image: &str) -> Option<String> {
    image
        .split_once('@')
        .map(|(_, digest)| digest.trim().to_string())
        .filter(|digest| digest.starts_with("sha256:") && digest.len() == "sha256:".len() + 64)
}

fn inspect_digest(image: &str) -> Result<String, String> {
    if image.is_empty() {
        return Err("the service has no image".to_string());
    }
    let output = Command::new("docker")
        .args([
            "image",
            "inspect",
            "--format",
            "{{index .RepoDigests 0}}",
            image,
        ])
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    digest_from_reference(text.trim()).ok_or_else(|| format!("no digest for {image}"))
}

/// Stack files mounted into one compose service. The compose file itself is
/// not a mount; a path has to appear in that service's block.
pub(crate) fn mounted_stack_files(compose: &str, service: &str) -> Vec<String> {
    let block = service_block(compose, service);
    [
        "docker-compose.yml",
        "mosquitto/mosquitto.conf",
        "fetch-matter-roots.sh",
    ]
    .into_iter()
    .filter(|path| block.contains(path))
    .map(str::to_string)
    .collect()
}

pub(crate) fn service_block(compose: &str, service: &str) -> String {
    let mut lines = Vec::new();
    let mut inside = false;
    for line in compose.lines() {
        let top_level = !line.is_empty() && !line.starts_with(' ') && !line.starts_with('#');
        if inside && top_level {
            break;
        }
        let header = line.starts_with("  ")
            && !line.starts_with("   ")
            && line.trim_end().ends_with(':')
            && !line.trim_start().starts_with('#');
        if header {
            if inside {
                break;
            }
            let name = line.trim().trim_end_matches(':').trim();
            inside = name == service;
            continue;
        }
        if inside {
            lines.push(line);
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{
        config_hash_label, digest_from_reference, install_log_reader_unit, log_reader_answers,
        mounted_stack_files, parse_config_hashes, parse_health, recreate_args,
    };
    use crate::install::ImagePull;

    /// The unit `scripts/install.sh` writes for a Home under `controller_dir`.
    fn installer_log_reader_unit(controller_dir: &str) -> String {
        let script = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../scripts/install.sh"
        ))
        .unwrap();
        let start = "cat >\"${LOG_READER_UNIT_FILE}\" <<UNIT\n";
        let body =
            &script[script.find(start).expect("the installer writes the unit") + start.len()..];
        let body = &body[..body.find("\nUNIT\n").expect("the heredoc ends")];
        format!("{body}\n")
            .replace(
                "${LOG_READER_BIN}",
                &format!("{controller_dir}/log-reader/nemu-logs"),
            )
            .replace("${INSTALL_DIR}", controller_dir)
    }

    #[test]
    fn the_updater_writes_the_log_reader_unit_the_installer_writes_once() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nemu-updater-unit-{nanos}"));
        let unit = dir.join("systemd/nemu-logs.service");
        let home = dir.join("nemu");

        assert!(install_log_reader_unit(&unit, &home).unwrap());
        assert!(!install_log_reader_unit(&unit, &home).unwrap());

        assert_eq!(
            std::fs::read_to_string(&unit).unwrap(),
            installer_log_reader_unit(home.to_str().unwrap())
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_last_service_does_not_claim_mounts_from_a_top_level_section_after_it() {
        let compose = "services:\n  nemu-core:\n    image: core\n  zigbee2mqtt:\n    image: z2m\nx-broker-config: ./mosquitto/mosquitto.conf\n";

        assert!(mounted_stack_files(compose, "zigbee2mqtt").is_empty());
    }

    #[test]
    fn the_log_reader_is_up_when_its_socket_answers_and_down_when_it_is_missing() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("nemu-updater-log-reader-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("logs.sock");
        assert!(!log_reader_answers(&socket));

        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            stream
                .write_all(b"{\"result\":\"refused\",\"error\":\"badRequest\"}\n")
                .unwrap();
        });
        assert!(log_reader_answers(&socket));
        server.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_service_mounts_only_the_stack_file_named_in_its_block() {
        let compose = "\
services:
  mosquitto:
    volumes:
      - ./mosquitto/mosquitto.conf:/mosquitto/config/mosquitto.conf:ro
  postgres:
    image: example/postgres@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  nemu-matter:
    image: example/nemu-matter@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
";
        assert_eq!(
            mounted_stack_files(compose, "mosquitto"),
            vec!["mosquitto/mosquitto.conf".to_string()]
        );
        assert!(mounted_stack_files(compose, "postgres").is_empty());
        assert!(mounted_stack_files(compose, "nemu-matter").is_empty());
    }

    #[test]
    fn an_install_recreate_never_downloads_and_a_rollback_recreate_fetches_a_missing_image() {
        assert_eq!(
            recreate_args("nemu-core", ImagePull::Never),
            [
                "up",
                "-d",
                "--no-deps",
                "--force-recreate",
                "--pull",
                "never",
                "nemu-core"
            ]
        );
        assert_eq!(
            recreate_args("nemu-core", ImagePull::Missing),
            [
                "up",
                "-d",
                "--no-deps",
                "--force-recreate",
                "--pull",
                "missing",
                "nemu-core"
            ]
        );
    }

    #[test]
    fn a_digest_pin_is_the_part_after_the_at_sign() {
        let digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assert_eq!(
            digest_from_reference(&format!("example/nemu-matter@{digest}")).as_deref(),
            Some(digest)
        );
        assert_eq!(digest_from_reference("example/nemu-matter:latest"), None);
    }

    #[test]
    fn core_health_comes_from_postgres_and_mosquitto() {
        let view =
            parse_health(r#"{"status":"ok","mqtt":true,"zigbee":false,"matter":true,"db":true}"#)
                .expect("health");
        assert!(view.answered);
        assert!(view.postgres_ok);
        assert!(view.mosquitto_ok);
        assert!(!view.zigbee_online);
        assert!(view.matter_online);
        assert!(!view.internet_reachable);
        assert!(!view.convex_reachable);
        assert!(!view.devices_online);
    }

    #[test]
    fn convex_and_internet_reachability_come_from_cores_passive_signal() {
        let reached = parse_health(
            r#"{"status":"ok","mqtt":true,"zigbee":true,"matter":true,"db":true,"convex":true,"internet":true}"#,
        )
        .expect("health");
        assert!(reached.convex_reachable);
        assert!(reached.internet_reachable);

        let unreached = parse_health(
            r#"{"status":"ok","mqtt":true,"zigbee":true,"matter":true,"db":true,"convex":false,"internet":false}"#,
        )
        .expect("health");
        assert!(!unreached.convex_reachable);
        assert!(!unreached.internet_reachable);
    }

    #[test]
    fn a_container_was_created_from_the_config_hash_in_its_compose_label() {
        let labels = "com.docker.compose.config-hash=9a6d20ae0b707411ac7357c756376a58f12984d5f7f73abda4a40cc7ed7ab185,com.docker.compose.project.config_files=/opt/nemu/docker-compose.yml,/opt/nemu/docker-compose.override.yml,com.docker.compose.service=postgres";
        assert_eq!(
            config_hash_label(labels).as_deref(),
            Some("9a6d20ae0b707411ac7357c756376a58f12984d5f7f73abda4a40cc7ed7ab185")
        );
        assert_eq!(
            config_hash_label("com.docker.compose.service=postgres"),
            None
        );
    }

    #[test]
    fn compose_config_hashes_are_one_service_and_hash_per_line() {
        let text = "a c7117225e02ab228ecd48c5748456b8b50a5a06b7f46c6ba7e785d5c0c940853\nb 1401a92039735b8870d9d445faadb5d72e9aa67ac7e0da35dfd665f96546bc41\n";
        assert_eq!(
            parse_config_hashes(text),
            vec![
                (
                    "a".to_string(),
                    "c7117225e02ab228ecd48c5748456b8b50a5a06b7f46c6ba7e785d5c0c940853".to_string()
                ),
                (
                    "b".to_string(),
                    "1401a92039735b8870d9d445faadb5d72e9aa67ac7e0da35dfd665f96546bc41".to_string()
                ),
            ]
        );
    }
}
