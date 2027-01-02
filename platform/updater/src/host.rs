use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ed25519_dalek::VerifyingKey;

use crate::HostBinary;
use crate::ReleaseChannel;
use crate::boot::KernelBoot;
use crate::build_identity::sha256;
use crate::command::run_within;
use crate::files;
use crate::install::{
    Clock, ContainerRuntime, CoreHealth, DATA_SERVICES, FreeSpace, HealthView, ImagePull,
    InstallEnv, InstallError, RunningService, ServiceContainer, SpaceReport, UpdaterArch, install,
};
use crate::manifest::{ManifestHost, ManifestHostError, verify_manifest};
use crate::manifest_download::{self, Answer, Fetched, KnownManifest, ManifestDownload};
use crate::os_release::{OS_IDENTITY_FILE, OsHost, SUPPORT_ACCESS_FILE};
use crate::os_update::{Downloads, OsUpdateEnv};
use crate::system_slot::RugixSlots;

const MANIFEST_DIR: &str = "updater/manifests";
const OS_FOLDER: &str = "os/";
const LOG_READER_SOCKET: &str = "run/logs.sock";
const UNIT_DIR: &str = "/etc/systemd/system";
const LOOK_WITHIN: Duration = Duration::from_secs(20);
const SWITCH_WITHIN: Duration = Duration::from_secs(90);

#[derive(Clone)]
pub struct DirectoryManifestHost {
    controller_dir: PathBuf,
    folder: &'static str,
}

impl DirectoryManifestHost {
    pub fn new(controller_dir: impl Into<PathBuf>) -> Self {
        Self {
            controller_dir: controller_dir.into(),
            folder: "",
        }
    }

    pub fn for_os_releases(self) -> Self {
        Self {
            folder: OS_FOLDER,
            ..self
        }
    }

    pub(crate) fn keep(&self, channel: ReleaseChannel, bytes: &[u8]) -> Result<(), String> {
        files::write(&self.path(channel), bytes)
    }

    fn path(&self, channel: ReleaseChannel) -> PathBuf {
        self.controller_dir
            .join(MANIFEST_DIR)
            .join(self.folder)
            .join(format!("{}.json", channel.as_str()))
    }
}

impl ManifestHost for DirectoryManifestHost {
    fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        let path = self.path(channel);
        if !path.is_file() {
            return Ok(None);
        }
        std::fs::read(path)
            .map(Some)
            .map_err(|error| ManifestHostError::Unavailable(error.to_string()))
    }
}

pub const DEFAULT_RELEASE_BASE_URL: &str = "https://get.nemu.sh";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManifestCaller {
    AsksAgain,
    AsksOnce,
}

#[derive(Debug, Clone, Copy)]
struct ManifestLimits {
    answer_within: Duration,
    connect_secs: u32,
    stalled_after_secs: u32,
    max_bytes: u64,
}

const MANIFEST_LIMITS: ManifestLimits = ManifestLimits {
    answer_within: Duration::from_secs(20),
    connect_secs: 15,
    stalled_after_secs: 30,
    max_bytes: 256 << 20,
};

#[derive(Clone)]
pub struct RemoteManifestHost {
    base_url: String,
    cache: DirectoryManifestHost,
    keeps_a_copy: bool,
    caller: ManifestCaller,
    limits: ManifestLimits,
}

impl RemoteManifestHost {
    pub fn new(
        controller_dir: impl Into<PathBuf>,
        base_url: impl Into<String>,
        caller: ManifestCaller,
    ) -> Self {
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            cache: DirectoryManifestHost::new(controller_dir),
            keeps_a_copy: true,
            caller,
            limits: MANIFEST_LIMITS,
        }
    }

    pub fn from_env(controller_dir: impl Into<PathBuf>, caller: ManifestCaller) -> Self {
        let base = std::env::var("NEMU_RELEASE_BASE_URL")
            .ok()
            .filter(|url| !url.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_RELEASE_BASE_URL.to_string());
        Self::new(controller_dir, base, caller)
    }

    pub fn for_os_releases(self) -> Self {
        Self {
            cache: self.cache.for_os_releases(),
            keeps_a_copy: false,
            ..self
        }
    }

    fn kept(&self, channel: ReleaseChannel) -> Fetched {
        if self.keeps_a_copy {
            self.cache.fetch(channel)
        } else {
            Ok(None)
        }
    }

    fn known(&self, channel: ReleaseChannel) -> Option<KnownManifest> {
        if !self.keeps_a_copy {
            return None;
        }
        let record = std::fs::read_to_string(self.etag_path(channel)).ok()?;
        let (digest, etag) = record.split_once('\n')?;
        let bytes = self.cache.fetch(channel).ok()??;
        (sha256(&bytes) == digest && self.verifies(&bytes)).then(|| KnownManifest {
            bytes,
            etag: etag.to_string(),
        })
    }

    fn keep(
        &self,
        channel: ReleaseChannel,
        bytes: &[u8],
        etag: Option<&str>,
    ) -> Result<(), String> {
        if !self.keeps_a_copy || !self.verifies(bytes) {
            return Ok(());
        }
        let _keeping = files::lock(&self.cache.path(channel).with_extension("json.lock"))?;
        self.cache.keep(channel, bytes)?;
        match etag {
            Some(etag) => files::write(
                &self.etag_path(channel),
                format!("{}\n{etag}", sha256(bytes)),
            ),
            None => Ok(()),
        }
    }

    fn verifies(&self, bytes: &[u8]) -> bool {
        load_release_key(&self.cache.controller_dir)
            .is_some_and(|key| verify_manifest(bytes, &key).is_ok())
    }

    fn etag_path(&self, channel: ReleaseChannel) -> PathBuf {
        self.cache.path(channel).with_extension("json.etag")
    }

    fn download(&self, channel: ReleaseChannel) -> Fetched {
        let url = format!(
            "{}/releases/{}{}.json",
            self.base_url,
            self.cache.folder,
            channel.as_str()
        );
        let ManifestLimits {
            connect_secs,
            stalled_after_secs,
            max_bytes,
            ..
        } = self.limits;
        match manifest_download::download(
            &url,
            connect_secs,
            stalled_after_secs,
            max_bytes,
            self.known(channel),
        ) {
            Ok(Answer::Sent { bytes, etag }) => {
                if let Err(error) = self.keep(channel, &bytes, etag.as_deref()) {
                    eprintln!("updater: {error}");
                }
                Ok(Some(bytes))
            }
            Ok(Answer::Unchanged(kept)) => Ok(Some(kept)),
            Ok(Answer::Missing) => Ok(None),
            Err(error) => {
                let failed = format!("could not fetch {url}: {error}");
                let Some(kept) = self.kept(channel)? else {
                    return Err(ManifestHostError::Unavailable(failed));
                };
                eprintln!("updater: {failed}; using the manifest it kept");
                Ok(Some(kept))
            }
        }
    }
}

impl ManifestHost for RemoteManifestHost {
    fn fetch(&self, channel: ReleaseChannel) -> Fetched {
        let host = self.clone();
        let download = ManifestDownload::join_or_start(&self.cache.path(channel), move || {
            host.download(channel)
        });
        if let Some(fetched) = download.wait_within(self.limits.answer_within) {
            return fetched;
        }
        if let Some(kept) = self.kept(channel)? {
            return Ok(Some(kept));
        }
        match self.caller {
            ManifestCaller::AsksOnce => download.wait(),
            ManifestCaller::AsksAgain => Err(ManifestHostError::Unavailable(
                "the manifest is still downloading, try again in a few minutes".to_string(),
            )),
        }
    }
}

const CONNECT_SECS: &str = "20";
const STALLED_BYTES_PER_SEC: &str = "10240";

struct CurlDownloads {
    stalled_after_secs: u32,
}

impl CurlDownloads {
    fn new() -> Self {
        Self {
            stalled_after_secs: 60,
        }
    }
}

impl Downloads for CurlDownloads {
    fn open(&self, url: &str) -> Result<Box<dyn Read>, String> {
        Command::new("curl")
            .args(["-sS", "-L", "--fail", "--connect-timeout", CONNECT_SECS])
            .args(["--speed-limit", STALLED_BYTES_PER_SEC])
            .args(["--speed-time", &self.stalled_after_secs.to_string()])
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map(|child| Box::new(CurlDownload(child)) as Box<dyn Read>)
            .map_err(|error| format!("could not run curl: {error}"))
    }
}

struct CurlDownload(Child);

impl Read for CurlDownload {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let Self(curl) = self;
        let read = match &mut curl.stdout {
            Some(body) => body.read(buffer)?,
            None => 0,
        };
        if read > 0 || curl.wait()?.success() {
            return Ok(read);
        }
        let mut error = String::new();
        if let Some(stderr) = &mut curl.stderr {
            stderr.read_to_string(&mut error)?;
        }
        Err(std::io::Error::other(error.trim().to_string()))
    }
}

impl Drop for CurlDownload {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn load_release_key(controller_dir: &Path) -> Option<VerifyingKey> {
    crate::wrapper::load_pin(controller_dir)
}

pub fn run_rollback(controller_dir: &Path) -> Result<(), crate::rollback::RollbackError> {
    with_host_env(controller_dir, |env| {
        crate::rollback::rollback(controller_dir, env)
    })
}

pub fn run_install(controller_dir: &Path, confirmed: Option<&str>) -> Result<(), InstallError> {
    with_host_env(controller_dir, |env| {
        install(controller_dir, env, confirmed)
    })
}

pub fn with_host_env<T>(controller_dir: &Path, use_env: impl FnOnce(&InstallEnv<'_>) -> T) -> T {
    let manifests = RemoteManifestHost::from_env(controller_dir, ManifestCaller::AsksAgain);
    let release_key = load_release_key(controller_dir);
    let runtime = DockerComposeRuntime::new(controller_dir);
    let health = HttpCoreHealth::from_env(controller_dir);
    let space = PosixFreeSpace::new(controller_dir);
    let clock = SystemClock;
    let os_manifests = manifests.clone().for_os_releases();
    let slots = RugixSlots::new();
    let downloads = CurlDownloads::new();
    use_env(&InstallEnv {
        manifests: &manifests,
        release_key: release_key.as_ref(),
        runtime: &runtime,
        health: &health,
        space: &space,
        clock: &clock,
        arch: UpdaterArch::from_host(),
        os: Some(OsUpdateEnv {
            host: OsHost {
                identity_file: Path::new(OS_IDENTITY_FILE),
                support_access_file: Path::new(SUPPORT_ACCESS_FILE),
                manifests: &os_manifests,
            },
            slots: &slots,
            downloads: &downloads,
            boot: &KernelBoot,
        }),
    })
}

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

pub struct HttpCoreHealth {
    url: String,
    log_reader_socket: PathBuf,
}

impl HttpCoreHealth {
    pub fn from_env(controller_dir: &Path) -> Self {
        let url = "http://127.0.0.1:6368/api/health".to_string();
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
        commissioning: false,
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
        commissioning: flag("commissioning"),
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

pub struct DockerComposeRuntime {
    dir: PathBuf,
}

impl DockerComposeRuntime {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn compose(&self, args: &[&str]) -> Result<String, String> {
        let output = Command::new("docker")
            .arg("compose")
            .args(args)
            .current_dir(&self.dir)
            .output()
            .map_err(|error| format!("container runtime is unavailable: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(format!(
                "container runtime is unavailable: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    fn compose_within(&self, args: &[&str], within: Duration) -> Result<String, String> {
        let mut command = Command::new("docker");
        command.arg("compose").args(args).current_dir(&self.dir);
        run_within(command, within)
            .map_err(|error| format!("container runtime is unavailable: {error}"))
    }

    fn compose_on(&self, command: &str, services: &[&str]) -> Result<(), String> {
        if services.is_empty() {
            return Ok(());
        }
        let mut args = vec![command];
        args.extend_from_slice(services);
        self.compose(&args).map(|_| ())
    }

    fn switch(&self, command: &str, services: &[&str]) -> Result<(), String> {
        if services.is_empty() {
            return Ok(());
        }
        self.compose_within(&[&[command], services].concat(), SWITCH_WITHIN)
            .map(|_| ())
    }

    fn data_services_that_are(&self, states: &[&str]) -> Result<Vec<&'static str>, String> {
        let mut args = vec!["ps", "--services"];
        for state in states {
            args.extend(["--status", state]);
        }
        let listed = self.compose(&args)?;
        Ok(DATA_SERVICES
            .into_iter()
            .filter(|service| listed.lines().any(|line| line.trim() == *service))
            .collect())
    }
}

fn docker(args: &[&str]) -> Result<String, String> {
    let output = Command::new("docker")
        .args(args)
        .output()
        .map_err(|error| format!("container runtime is unavailable: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "container runtime is unavailable: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

impl ContainerRuntime for DockerComposeRuntime {
    fn services(&self) -> Result<Vec<RunningService>, String> {
        let compose =
            std::fs::read_to_string(self.dir.join("docker-compose.yml")).unwrap_or_default();
        let text = self.compose(&["ps", "--all", "--format", "json"])?;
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

    fn container(&self, service: &str) -> Result<Option<ServiceContainer>, String> {
        let listed = self.compose(&["ps", "--all", "--quiet", service])?;
        let Some(id) = listed.split_whitespace().next() else {
            return Ok(None);
        };
        parse_container(&docker(&["inspect", "--type", "container", id])?).map(Some)
    }

    fn quiesce(&self) -> Result<(), String> {
        self.compose_on(
            "pause",
            &self.data_services_that_are(&["running", "restarting"])?,
        )
    }

    fn resume(&self) -> Result<(), String> {
        self.compose_on("unpause", &self.data_services_that_are(&["paused"])?)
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

    fn remove_images_except(&self, repository: &str, keep: &[&str]) -> Result<Vec<String>, String> {
        let superseded = || -> Result<Vec<String>, String> {
            let listing = docker(&image_digests_args(repository))?;
            Ok(superseded_digests(&listing, keep)
                .into_iter()
                .map(str::to_string)
                .collect())
        };
        let mut all_removed = true;
        for digest in superseded()? {
            if let Err(error) = docker(&["rmi", &format!("{repository}@{digest}")]) {
                eprintln!("updater: could not remove an old image: {error}");
                all_removed = false;
            }
        }
        if all_removed {
            return Ok(Vec::new());
        }
        superseded()
    }

    fn recreate(&self, service: &str, _digest: &str, pull: ImagePull) -> Result<(), String> {
        let containers = self.compose(&["ps", "--all", "--quiet", service])?;
        let earlier_recreate_was_cut_off = containers.lines().count() > 1;
        if earlier_recreate_was_cut_off {
            self.compose(&["rm", "--stop", "--force", service])?;
        }
        self.compose(&recreate_args(service, pull)).map(|_| ())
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
        self.compose_on("pause", &[service])
    }

    fn unpause(&self, service: &str) -> Result<(), String> {
        self.compose_on("unpause", &[service])
    }

    fn running(&self) -> Result<Vec<String>, String> {
        let listed =
            self.compose_within(&["ps", "--services", "--status", "running"], LOOK_WITHIN)?;
        Ok(listed.lines().map(|name| name.trim().to_string()).collect())
    }

    fn host_binary_runs(&self, binary: HostBinary) -> bool {
        let mut is_active = Command::new("systemctl");
        is_active.args(["is-active", "--quiet", binary.unit_name()]);
        run_within(is_active, LOOK_WITHIN).is_ok()
    }

    fn stop(&self, services: &[&str]) -> Result<(), String> {
        self.switch("stop", services)
    }

    fn start(&self, services: &[&str]) -> Result<(), String> {
        self.switch("start", services)
    }

    fn host_unit_outdated(&self, binary: HostBinary) -> bool {
        binary.unit_outdated(&Path::new(UNIT_DIR).join(binary.unit_name()), &self.dir)
    }

    fn enable_host_binary(&self, binary: HostBinary) -> Result<(), String> {
        let failed =
            |error: String| format!("could not start the {}: {error}", binary.display_name());
        let unit = Path::new(UNIT_DIR).join(binary.unit_name());
        let written = binary.install_unit(&unit, &self.dir).map_err(failed)?;
        if written {
            systemctl(&["daemon-reload"]).map_err(failed)?;
        }
        systemctl(&["enable", "--now", "--no-block", binary.unit_name()]).map_err(failed)
    }

    fn restart_host_binary(&self, binary: HostBinary) -> Result<(), String> {
        self.enable_host_binary(binary)?;
        systemctl(&["restart", binary.unit_name()])
            .map_err(|error| format!("could not start the {}: {error}", binary.display_name()))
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

fn config_hash_label(labels: &str) -> Option<String> {
    labels
        .split(',')
        .find_map(|label| label.strip_prefix("com.docker.compose.config-hash="))
        .map(|hash| hash.trim().to_string())
        .filter(|hash| !hash.is_empty())
}

fn parse_config_hashes(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let (service, hash) = line.trim().split_once(' ')?;
            Some((service.to_string(), hash.trim().to_string()))
        })
        .collect()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedContainer {
    state: InspectedState,
    host_config: InspectedHostConfig,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedState {
    started_at: chrono::DateTime<chrono::Utc>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedHostConfig {
    devices: Option<Vec<InspectedDevice>>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct InspectedDevice {
    path_on_host: PathBuf,
    path_in_container: PathBuf,
}

fn parse_container(inspect: &str) -> Result<ServiceContainer, String> {
    let [container]: [InspectedContainer; 1] = serde_json::from_str(inspect)
        .map_err(|error| format!("unreadable docker inspect output: {error}"))?;
    Ok(ServiceContainer {
        devices: container
            .host_config
            .devices
            .unwrap_or_default()
            .into_iter()
            .map(|device| (device.path_on_host, device.path_in_container))
            .collect(),
        started_at_nanos: container
            .state
            .started_at
            .timestamp_nanos_opt()
            .and_then(|nanos| u64::try_from(nanos).ok())
            .unwrap_or(0),
    })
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

fn image_digests_args(repository: &str) -> [&str; 6] {
    [
        "images",
        "--all",
        "--digests",
        "--format",
        "{{.Digest}}",
        repository,
    ]
}

fn superseded_digests<'a>(listing: &'a str, keep: &[&str]) -> Vec<&'a str> {
    listing
        .lines()
        .map(str::trim)
        .filter(|digest| digest.starts_with("sha256:") && !keep.contains(digest))
        .collect()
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
#[path = "manifest_host_tests.rs"]
mod manifest_host_tests;

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::os::unix::net::UnixListener;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use super::{
        CurlDownloads, config_hash_label, digest_from_reference, image_digests_args,
        log_reader_answers, mounted_stack_files, parse_config_hashes, parse_container,
        parse_health, recreate_args, superseded_digests,
    };
    use crate::HostBinary;
    use crate::install::ImagePull;
    use crate::os_update::Downloads;

    fn file_server(answer: impl Fn(&str) -> (String, Duration) + Send + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                let mut request = String::new();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                while reader.read_line(&mut request).unwrap() > 2 {}
                let (response, open_for) = answer(request.split(' ').nth(1).unwrap());
                let _ = socket.write_all(response.as_bytes());
                std::thread::sleep(open_for);
            }
        });
        url
    }

    fn downloaded(url: &str) -> Result<Vec<u8>, String> {
        let downloads = CurlDownloads {
            stalled_after_secs: 1,
        };
        let mut bytes = Vec::new();
        downloads
            .open(url)?
            .read_to_end(&mut bytes)
            .map(|_| bytes)
            .map_err(|error| error.to_string())
    }

    #[test]
    fn a_download_follows_redirects_to_the_file() {
        let url = file_server(|path| {
            let response = match path {
                "/release" => {
                    "HTTP/1.1 302 Found\r\nLocation: /moved\r\nContent-Length: 9\r\nConnection: close\r\n\r\nelsewhere"
                }
                "/moved" => {
                    "HTTP/1.1 301 Moved\r\nLocation: /file\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                }
                _ => "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nbundle",
            };
            (response.to_string(), Duration::ZERO)
        });

        assert_eq!(
            downloaded(&format!("{url}/release")),
            Ok(b"bundle".to_vec())
        );
    }

    #[test]
    fn a_missing_or_cut_off_file_is_a_failed_download() {
        let url = file_server(|path| {
            let status = if path == "/missing" {
                "404 Not Found"
            } else {
                "200 OK"
            };
            (
                format!(
                    "HTTP/1.1 {status}\r\nContent-Length: 60\r\nConnection: close\r\n\r\nonly this"
                ),
                Duration::ZERO,
            )
        });

        let missing = downloaded(&format!("{url}/missing")).unwrap_err();
        assert!(missing.contains("404"), "{missing}");
        let cut_off = downloaded(&format!("{url}/cut-off")).unwrap_err();
        assert!(cut_off.starts_with("curl: (18)"), "{cut_off}");
        assert!(downloaded("http://127.0.0.1:1/file").is_err());
    }

    #[test]
    fn a_download_that_stalls_gives_up() {
        let url = file_server(|_| {
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 60\r\n\r\nonly this".to_string(),
                Duration::from_secs(60),
            )
        });
        let started = Instant::now();

        let stalled = downloaded(&url).unwrap_err();

        assert!(stalled.starts_with("curl: (28)"), "{stalled}");
        assert!(started.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn a_container_reads_its_devices_and_when_it_last_started() {
        let inspected = |started_at: &str, devices: &str| {
            parse_container(&format!(
                r#"[{{"State":{{"StartedAt":"{started_at}"}},"HostConfig":{{"Devices":{devices}}}}}]"#
            ))
            .unwrap()
        };

        let given = inspected(
            "2026-12-28T09:14:03.51820733Z",
            r#"[{"PathOnHost":"/dev/serial/by-id/usb-stick","PathInContainer":"/dev/ttyACM1","CgroupPermissions":"rwm"}]"#,
        );
        assert_eq!(
            given.devices,
            [("/dev/serial/by-id/usb-stick".into(), "/dev/ttyACM1".into())]
        );
        assert_eq!(given.started_at_nanos, 1_798_449_243_518_207_330);

        let never_started = inspected("0001-01-01T00:00:00Z", "null");
        assert!(never_started.devices.is_empty());
        assert_eq!(never_started.started_at_nanos, 0);
    }

    fn installer_unit(binary: HostBinary, controller_dir: &str) -> String {
        let (unit_file, bin) = match binary {
            HostBinary::LogReader => ("${LOG_READER_UNIT_FILE}", "${LOG_READER_BIN}"),
            HostBinary::Archiver => ("${ARCHIVER_UNIT_FILE}", "${ARCHIVER_BIN}"),
            HostBinary::Restarter => ("${RESTARTER_UNIT_FILE}", "${RESTARTER_BIN}"),
        };
        let script = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../scripts/install.sh"
        ))
        .unwrap();
        let start = format!("cat >\"{unit_file}\" <<UNIT\n");
        let body =
            &script[script.find(&start).expect("the installer writes the unit") + start.len()..];
        let body = &body[..body.find("\nUNIT\n").expect("the heredoc ends")];
        let (_, shared) = script
            .split_once("\nHOST_DAEMON_SANDBOX='")
            .expect("the installer has the shared sandbox");
        let (shared, _) = shared.split_once('\'').expect("the shared sandbox ends");
        format!("{body}\n")
            .replace("${HOST_DAEMON_SANDBOX}", shared)
            .replace(bin, &format!("{controller_dir}/{}", binary.path()))
            .replace("${INSTALL_DIR}", controller_dir)
    }

    fn nemu_os_unit(binary: HostBinary) -> String {
        std::fs::read_to_string(format!(
            "{}/../../os/recipes/nemu/files/usr/share/nemu-os/first-start/units/{}",
            env!("CARGO_MANIFEST_DIR"),
            binary.unit_name()
        ))
        .unwrap()
    }

    #[test]
    fn the_updater_the_installer_and_first_start_write_the_same_host_daemon_units() {
        for binary in HostBinary::ALL {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("nemu-updater-unit-{nanos}"));
            let unit = dir.join("systemd").join(binary.unit_name());
            let home = dir.join("nemu");

            assert!(binary.unit_outdated(&unit, &home));
            assert!(binary.install_unit(&unit, &home).unwrap());
            assert!(!binary.install_unit(&unit, &home).unwrap());
            assert!(!binary.unit_outdated(&unit, &home));

            let written = std::fs::read_to_string(&unit).unwrap();
            let home = home.to_str().unwrap();
            assert_eq!(written, installer_unit(binary, home), "{binary:?}");
            assert_eq!(
                written,
                nemu_os_unit(binary).replace("/opt/nemu", home),
                "{binary:?}"
            );
            std::fs::remove_dir_all(&dir).unwrap();
        }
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
    fn images_pulled_by_digest_are_listed_on_the_overlay2_store_too() {
        assert!(image_digests_args("example/nemu-core").contains(&"--all"));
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
    fn only_listed_digests_outside_the_kept_set_are_superseded() {
        let listing = "sha256:aa\nsha256:bb\n<none>\n\nsha256:cc\n";

        assert_eq!(
            superseded_digests(listing, &["sha256:bb"]),
            vec!["sha256:aa", "sha256:cc"]
        );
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
