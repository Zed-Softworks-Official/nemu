use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::clock_sync::{ClockSync, ClockSyncSource, KernelClockSync};
use crate::host::ManifestCaller;
use crate::link::{LinkAnswer, UpdaterLinks};
use crate::os_release::{OS_IDENTITY_FILE, OsHost, SUPPORT_ACCESS_FILE};
use crate::os_trial::{self, InstallNow, OsInstallRefusal, OsInstallRefusalReason};
use crate::update_window::{restart_when_due, trusted_now};
use crate::{
    HostJob, HostLock, HostLockError, ReleaseChannel, ReleaseStatus, SERIAL_BY_ID, SystemClock,
    UpdateWindow, ZigbeeCoordinator,
};

pub const SOCKET_PATH: &str = "run/updater.sock";
pub const EXIT_RESTART_FOR_BINARY: i32 = 75;
pub const DEFAULT_CLIENT_UID: u32 = 10001;
const HOURLY_TICK_SECS: u64 = 60;
const REQUEST_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Request {
    Status,
    LocalStatus,
    Maintenance,
    Install {
        #[serde(default, rename = "platformVersion")]
        platform_version: Option<String>,
    },
    Rollback,
    InstallOsRelease,
    SetUpdateWindow {
        start: String,
        end: String,
        timezone: String,
    },
    SwitchChannel {
        channel: ReleaseChannel,
    },
    OpenLink {
        client: String,
        offer: String,
    },
    CanaryConvexSiteUrl {
        channel: ReleaseChannel,
    },
    ClockSync,
    ZigbeeCoordinator,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwitchOutcome {
    pub channel: ReleaseChannel,
    pub installed: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", untagged)]
pub enum Response {
    Status {
        ok: bool,
        status: ReleaseStatus,
    },
    Maintenance {
        ok: bool,
        maintenance: bool,
    },
    Started {
        ok: bool,
        started: bool,
    },
    Switched {
        ok: bool,
        switch: SwitchOutcome,
    },
    Linked {
        ok: bool,
        link: LinkAnswer,
    },
    UpdateWindow {
        ok: bool,
        #[serde(rename = "updateWindow")]
        update_window: UpdateWindow,
    },
    Error {
        ok: bool,
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<OsInstallRefusalReason>,
    },
    ClockSync {
        ok: bool,
        #[serde(rename = "clockSync")]
        clock_sync: ClockSync,
    },
    ZigbeeCoordinator {
        ok: bool,
        #[serde(rename = "zigbeeCoordinator", deserialize_with = "Option::deserialize")]
        zigbee_coordinator: Option<ZigbeeCoordinator>,
    },
    CanaryConvex {
        ok: bool,
        #[serde(rename = "canaryConvexSiteUrl")]
        canary_convex_site_url: Option<String>,
    },
}

impl Response {
    fn error(message: impl Into<String>) -> Self {
        Self::Error {
            ok: false,
            error: message.into(),
            reason: None,
        }
    }
}

impl From<OsInstallRefusal> for Response {
    fn from(OsInstallRefusal { reason, message }: OsInstallRefusal) -> Self {
        Self::Error {
            ok: false,
            error: message,
            reason,
        }
    }
}

pub trait UpdaterOps: Send + Sync {
    fn status(&self) -> Result<ReleaseStatus, String>;
    fn local_status(&self) -> Result<ReleaseStatus, String>;
    fn maintenance_mode(&self) -> bool;
    fn start_install(&self, platform_version: Option<&str>) -> Result<(), String>;
    fn start_rollback(&self) -> Result<(), String>;
    fn start_os_release_install(&self) -> Result<(), OsInstallRefusal>;
    fn set_update_window(&self, window: &UpdateWindow) -> Result<(), String>;
    fn switch_channel(&self, channel: ReleaseChannel) -> Result<SwitchOutcome, String>;
    fn open_link(&self, client: &str, offer: &str) -> Result<LinkAnswer, String>;
    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String>;
    fn clock_sync(&self) -> ClockSync;
    fn zigbee_coordinator(&self) -> Option<ZigbeeCoordinator>;
}

pub fn handle_line(line: &str, ops: &dyn UpdaterOps) -> Response {
    let request: Request = match serde_json::from_str(line.trim()) {
        Ok(request) => request,
        Err(_) => return Response::error("unknown request"),
    };
    let result = match request {
        Request::Status => ops
            .status()
            .map(|status| Response::Status { ok: true, status }),
        Request::LocalStatus => ops
            .local_status()
            .map(|status| Response::Status { ok: true, status }),
        Request::Maintenance => Ok(Response::Maintenance {
            ok: true,
            maintenance: ops.maintenance_mode(),
        }),
        Request::Install { platform_version } => ops
            .start_install(platform_version.as_deref())
            .map(|()| Response::Started {
                ok: true,
                started: true,
            }),
        Request::Rollback => ops.start_rollback().map(|()| Response::Started {
            ok: true,
            started: true,
        }),
        Request::InstallOsRelease => {
            Ok(ops
                .start_os_release_install()
                .map_or_else(Response::from, |()| Response::Started {
                    ok: true,
                    started: true,
                }))
        }
        Request::SetUpdateWindow {
            start,
            end,
            timezone,
        } => UpdateWindow::parse(&start, &end, &timezone)
            .map_err(|error| error.to_string())
            .and_then(|update_window| {
                ops.set_update_window(&update_window)?;
                Ok(Response::UpdateWindow {
                    ok: true,
                    update_window,
                })
            }),
        Request::SwitchChannel { channel } => ops
            .switch_channel(channel)
            .map(|switch| Response::Switched { ok: true, switch }),
        Request::OpenLink { client, offer } => ops
            .open_link(&client, &offer)
            .map(|link| Response::Linked { ok: true, link }),
        Request::CanaryConvexSiteUrl { channel } => {
            ops.canary_convex_site_url(channel)
                .map(|canary_convex_site_url| Response::CanaryConvex {
                    ok: true,
                    canary_convex_site_url,
                })
        }
        Request::ClockSync => Ok(Response::ClockSync {
            ok: true,
            clock_sync: ops.clock_sync(),
        }),
        Request::ZigbeeCoordinator => Ok(Response::ZigbeeCoordinator {
            ok: true,
            zigbee_coordinator: ops.zigbee_coordinator(),
        }),
    };
    result.unwrap_or_else(Response::error)
}

pub fn bind(socket: &Path, client_uid: u32) -> std::io::Result<UnixListener> {
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent)?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o711))?;
    }
    if socket.exists() {
        std::fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    chown(socket, client_uid)?;
    Ok(listener)
}

pub(crate) fn chown(path: &Path, uid: u32) -> std::io::Result<()> {
    let bytes = std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str());
    let path = std::ffi::CString::new(bytes)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if unsafe { libc::geteuid() } != 0 {
        return Ok(());
    }
    // SAFETY: `path` is a NUL-terminated C string that outlives the call. A gid of `u32::MAX`
    let rc = unsafe { libc::chown(path.as_ptr(), uid, u32::MAX) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

pub fn serve(listener: UnixListener, ops: Arc<dyn UpdaterOps>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let ops = Arc::clone(&ops);
        std::thread::spawn(move || answer(stream, ops.as_ref()));
    }
}

fn answer(stream: UnixStream, ops: &dyn UpdaterOps) {
    let timeout = Some(Duration::from_secs(REQUEST_TIMEOUT_SECS));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let mut line = String::new();
    let mut reader = BufReader::new(&stream);
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let response = handle_line(&line, ops);
    let Ok(mut bytes) = serde_json::to_vec(&response) else {
        return;
    };
    bytes.push(b'\n');
    let mut writer = &stream;
    let _ = writer.write_all(&bytes);
}

pub struct HostOps {
    controller_dir: PathBuf,
    busy: Arc<AtomicBool>,
    install_os_release_when_free: AtomicBool,
    links: Option<UpdaterLinks>,
}

impl HostOps {
    pub fn new(controller_dir: impl Into<PathBuf>) -> Self {
        Self {
            controller_dir: controller_dir.into(),
            busy: Arc::new(AtomicBool::new(false)),
            install_os_release_when_free: AtomicBool::new(false),
            links: None,
        }
    }

    pub fn with_links(self, links: UpdaterLinks) -> Self {
        Self {
            links: Some(links),
            ..self
        }
    }

    fn already_running(&self) -> String {
        match HostLock::look(&self.controller_dir) {
            Err(error @ HostLockError::Busy(Some(HostJob::OsUpdate))) => error.to_string(),
            _ => "another update operation is already running".to_string(),
        }
    }

    fn in_background(
        &self,
        name: &'static str,
        work: impl FnOnce(&Path) -> Result<bool, String> + Send + 'static,
    ) -> Result<(), String> {
        if crate::os_update::trial_start_underway(&self.controller_dir)
            || self.busy.swap(true, Ordering::SeqCst)
        {
            return Err(self.already_running());
        }
        let busy = Arc::clone(&self.busy);
        let dir = self.controller_dir.clone();
        std::thread::spawn(move || {
            let before = crate::install::current_generation(&dir);
            match work(&dir) {
                Ok(_) => eprintln!("updater: {name} finished"),
                Err(error) => eprintln!("updater: {name} failed: {error}"),
            }
            busy.store(false, Ordering::SeqCst);
            restart_if_binary_changed(&dir, before);
        });
        Ok(())
    }

    fn start_or_remember(&self, install: InstallNow) {
        let started = match install {
            InstallNow::Start(accepted) => self
                .in_background("OS update", move |dir| {
                    crate::host::with_host_env(dir, |env| accepted.install(dir, env)).map(|()| true)
                })
                .is_ok(),
            InstallNow::WhenFree => false,
        };
        if !started {
            self.install_os_release_when_free
                .store(true, Ordering::SeqCst);
        }
    }

    pub fn spawn_hourly(self: &Arc<Self>) {
        let ops = Arc::clone(self);
        ops.busy.store(true, Ordering::SeqCst);
        std::thread::spawn(move || {
            ops.resume_os_update();
            ops.busy.store(false, Ordering::SeqCst);
            ops.install_missing_host_binaries();
            loop {
                ops.follow_zigbee_coordinator();
                ops.hourly_tick();
                ops.renew_host_units();
                ops.restart_for_os_release();
                std::thread::sleep(Duration::from_secs(HOURLY_TICK_SECS));
            }
        });
    }

    #[cfg(test)]
    pub(crate) fn installs_os_release_when_free(&self) -> bool {
        self.install_os_release_when_free.load(Ordering::SeqCst)
    }

    fn resume_os_update(&self) {
        let resumed = crate::host::with_host_env(&self.controller_dir, |env| {
            os_trial::resume(&self.controller_dir, env)
        });
        if let Err(error) = resumed {
            eprintln!("updater: could not finish an OS update yet: {error}");
        }
    }

    fn renew_host_units(&self) {
        let result = crate::host::with_host_env(&self.controller_dir, |env| {
            crate::install::renew_host_units(&self.controller_dir, env)
        });
        if let Err(error) = result {
            eprintln!("updater: could not renew a host daemon's unit: {error}");
        }
    }

    fn install_missing_host_binaries(&self) {
        let result = crate::host::with_host_env(&self.controller_dir, |env| {
            crate::install::install_missing_host_binaries(&self.controller_dir, env)
        });
        if let Err(error) = result {
            eprintln!("updater: could not install a missing host daemon: {error}");
        }
    }

    fn follow_zigbee_coordinator(&self) {
        let followed = crate::zigbee_coordinator::follow_zigbee_coordinator(
            &self.controller_dir,
            Path::new(SERIAL_BY_ID),
            &crate::DockerComposeRuntime::new(&self.controller_dir),
        );
        if let Err(error) = followed {
            eprintln!("updater: could not follow the Zigbee coordinator: {error}");
        }
    }

    fn hourly_tick(&self) {
        if self.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let before = crate::install::current_generation(&self.controller_dir);
        let result = crate::host::with_host_env(&self.controller_dir, |env| {
            crate::install::hourly_check(&self.controller_dir, env)
        });
        match result {
            Ok(true) => eprintln!("updater: hourly check installed a Release"),
            Ok(false) => {}
            Err(error) => eprintln!("updater: hourly check failed: {error}"),
        }
        self.busy.store(false, Ordering::SeqCst);
        restart_if_binary_changed(&self.controller_dir, before);
    }

    fn restart_for_os_release(&self) {
        if self.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let asked = self
            .install_os_release_when_free
            .swap(false, Ordering::SeqCst);
        let restarted = crate::host::with_host_env(&self.controller_dir, |env| {
            if asked {
                os_trial::install_remembered(&self.controller_dir, env)
            } else {
                restart_when_due(&self.controller_dir, env, &KernelClockSync)
            }
        });
        if let Err(error) = restarted {
            eprintln!("updater: could not restart for an OS update: {error}");
        }
        self.busy.store(false, Ordering::SeqCst);
    }
}

fn restart_if_binary_changed(controller_dir: &Path, before: u64) {
    if crate::install::current_generation(controller_dir) != before {
        eprintln!("updater: the Updater binary changed; restarting");
        std::process::exit(EXIT_RESTART_FOR_BINARY);
    }
}

impl UpdaterOps for HostOps {
    fn status(&self) -> Result<ReleaseStatus, String> {
        let manifests = crate::host::RemoteManifestHost::from_env(
            &self.controller_dir,
            ManifestCaller::AsksAgain,
        );
        let key = crate::host::load_release_key(&self.controller_dir);
        let os_manifests = manifests.clone().for_os_releases();
        crate::os_release::status(
            &self.controller_dir,
            &manifests,
            &OsHost {
                identity_file: Path::new(OS_IDENTITY_FILE),
                support_access_file: Path::new(SUPPORT_ACCESS_FILE),
                manifests: &os_manifests,
            },
            key.as_ref(),
            crate::UpdaterArch::from_host(),
            trusted_now(&SystemClock, &KernelClockSync),
        )
        .map_err(|error| error.to_string())
    }

    fn local_status(&self) -> Result<ReleaseStatus, String> {
        let now = trusted_now(&SystemClock, &KernelClockSync);
        crate::os_release::local_status(
            &self.controller_dir,
            Path::new(OS_IDENTITY_FILE),
            Path::new(SUPPORT_ACCESS_FILE),
            now,
        )
        .map_err(|error| error.to_string())
    }

    fn maintenance_mode(&self) -> bool {
        crate::maintenance_mode(&self.controller_dir)
    }

    fn start_install(&self, platform_version: Option<&str>) -> Result<(), String> {
        let confirmed = platform_version.map(str::to_string);
        self.in_background("install", move |dir| {
            crate::host::run_install(dir, confirmed.as_deref())
                .map(|()| true)
                .map_err(|error| error.to_string())
        })
    }

    fn start_rollback(&self) -> Result<(), String> {
        self.in_background("rollback", |dir| {
            crate::host::run_rollback(dir)
                .map(|()| true)
                .map_err(|error| error.to_string())
        })
    }

    fn start_os_release_install(&self) -> Result<(), OsInstallRefusal> {
        let accepted = crate::host::with_host_env(&self.controller_dir, |env| {
            os_trial::accept_now(&self.controller_dir, env)
        })?;
        self.start_or_remember(accepted);
        Ok(())
    }

    fn set_update_window(&self, window: &UpdateWindow) -> Result<(), String> {
        window.store(&self.controller_dir)
    }

    fn switch_channel(&self, channel: ReleaseChannel) -> Result<SwitchOutcome, String> {
        if self.busy.load(Ordering::SeqCst) {
            return Err(self.already_running());
        }
        let saved = crate::host::with_host_env(&self.controller_dir, |env| {
            crate::channel::save_channel(&self.controller_dir, channel, env)
        })
        .map_err(|error| error.to_string())?;
        if saved.installed {
            self.start_install(None)?;
        }
        Ok(SwitchOutcome {
            channel: saved.channel,
            installed: saved.installed,
        })
    }

    fn open_link(&self, client: &str, offer: &str) -> Result<LinkAnswer, String> {
        self.links
            .as_ref()
            .ok_or_else(|| "the Updater link endpoint is not running".to_string())?
            .answer(client, offer)
    }

    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String> {
        crate::host::with_host_env(&self.controller_dir, |env| {
            crate::channel::canary_convex_site_url_of(channel, env)
        })
        .map_err(|error| error.to_string())
    }

    fn clock_sync(&self) -> ClockSync {
        KernelClockSync.clock_sync()
    }

    fn zigbee_coordinator(&self) -> Option<ZigbeeCoordinator> {
        crate::zigbee_coordinator(&self.controller_dir, Path::new(SERIAL_BY_ID))
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixStream;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};

    use super::{HostOps, Response, SwitchOutcome, UpdaterOps, bind, handle_line, serve};
    use crate::link::LinkAnswer;
    use crate::os_trial::accept_now;
    use crate::os_update::tests::Controller;
    use crate::test_support::TempHome;
    use crate::{AvailableRelease, HostJob, HostLock, ReleaseChannel, ReleaseStatus};

    #[derive(Default)]
    struct Fake {
        calls: Mutex<Vec<String>>,
    }

    fn status() -> ReleaseStatus {
        ReleaseStatus {
            platform_version: "0.1.1".to_string(),
            channel: ReleaseChannel::Stable,
            newer_release_available: true,
            available_release: Some(AvailableRelease {
                platform_version: "0.1.2".to_string(),
                release_notes: Some("- Faster pairing".to_string()),
            }),
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
            os: None,
        }
    }

    fn local_status() -> ReleaseStatus {
        ReleaseStatus {
            newer_release_available: false,
            available_release: None,
            ..status()
        }
    }

    impl UpdaterOps for Fake {
        fn status(&self) -> Result<ReleaseStatus, String> {
            self.calls.lock().unwrap().push("status".into());
            Ok(status())
        }

        fn local_status(&self) -> Result<ReleaseStatus, String> {
            self.calls.lock().unwrap().push("localStatus".into());
            Ok(local_status())
        }

        fn maintenance_mode(&self) -> bool {
            self.calls.lock().unwrap().push("maintenance".into());
            true
        }

        fn start_install(&self, platform_version: Option<&str>) -> Result<(), String> {
            let call = match platform_version {
                Some(version) => format!("install:{version}"),
                None => "install".to_string(),
            };
            self.calls.lock().unwrap().push(call);
            Ok(())
        }

        fn start_rollback(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("rollback".into());
            Err("no Rollback snapshot".into())
        }

        fn start_os_release_install(&self) -> Result<(), crate::OsInstallRefusal> {
            self.calls.lock().unwrap().push("installOsRelease".into());
            Ok(())
        }

        fn set_update_window(&self, _window: &crate::UpdateWindow) -> Result<(), String> {
            self.calls.lock().unwrap().push("setUpdateWindow".into());
            Ok(())
        }

        fn switch_channel(&self, channel: ReleaseChannel) -> Result<SwitchOutcome, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("switch:{}", channel.as_str()));
            Ok(SwitchOutcome {
                channel,
                installed: false,
            })
        }

        fn open_link(&self, client: &str, _offer: &str) -> Result<LinkAnswer, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("openLink:{client}"));
            Ok(LinkAnswer {
                answer: "v=0".into(),
                fingerprint: "sha-256 AB".into(),
            })
        }

        fn canary_convex_site_url(
            &self,
            channel: ReleaseChannel,
        ) -> Result<Option<String>, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("canaryConvex:{}", channel.as_str()));
            Ok((channel == ReleaseChannel::Canary)
                .then(|| "https://canary-convex.example.site".to_string()))
        }

        fn clock_sync(&self) -> crate::ClockSync {
            self.calls.lock().unwrap().push("clockSync".into());
            crate::ClockSync::Synchronized
        }

        fn zigbee_coordinator(&self) -> Option<crate::ZigbeeCoordinator> {
            self.calls.lock().unwrap().push("zigbeeCoordinator".into());
            Some(crate::ZigbeeCoordinator::Unclear)
        }
    }

    #[test]
    fn a_request_that_an_os_update_holds_up_says_so() {
        let home = TempHome::new();
        let ops = HostOps::new(home.path());
        ops.busy.store(true, Ordering::SeqCst);
        let refusals = || {
            [
                ops.start_install(None),
                ops.start_rollback(),
                ops.switch_channel(ReleaseChannel::Canary).map(|_| ()),
            ]
        };
        let refused = |reason: &str| [(); 3].map(|()| Err(reason.to_string()));

        let os_update = HostLock::acquire(home.path(), HostJob::OsUpdate).unwrap();
        assert_eq!(
            refusals(),
            refused("an OS update is running, try again after it")
        );

        drop(os_update);
        assert_eq!(
            refusals(),
            refused("another update operation is already running")
        );
    }

    #[test]
    fn an_os_release_asked_for_while_the_updater_is_busy_is_remembered() {
        let controller = Controller::offering("0.4.0");
        let dir = controller.home.path();
        let ops = HostOps::new(dir);
        ops.busy.store(true, Ordering::SeqCst);
        let accepted = controller.daemon.with_env(|env| accept_now(dir, env));

        ops.start_or_remember(accepted.unwrap());

        assert!(ops.installs_os_release_when_free());
        HostLock::try_acquire(dir, HostJob::Backup).expect("the host is free");
    }

    #[test]
    fn a_channels_canary_convex_is_answered_on_the_wire() {
        let fake = Fake::default();
        let answer = |line| serde_json::to_value(handle_line(line, &fake)).unwrap();

        assert_eq!(
            answer(r#"{"op":"canaryConvexSiteUrl","channel":"canary"}"#),
            serde_json::json!({"ok": true, "canaryConvexSiteUrl": "https://canary-convex.example.site"})
        );
        assert_eq!(
            answer(r#"{"op":"canaryConvexSiteUrl","channel":"stable"}"#),
            serde_json::json!({"ok": true, "canaryConvexSiteUrl": null})
        );
        assert_eq!(
            *fake.calls.lock().unwrap(),
            ["canaryConvex:canary", "canaryConvex:stable"]
        );
    }

    #[test]
    fn each_answer_reads_back_as_itself() {
        let answers = [
            Response::Status {
                ok: true,
                status: status(),
            },
            Response::UpdateWindow {
                ok: true,
                update_window: crate::UpdateWindow::default(),
            },
            Response::Maintenance {
                ok: true,
                maintenance: true,
            },
            Response::Started {
                ok: true,
                started: true,
            },
            Response::Switched {
                ok: true,
                switch: SwitchOutcome {
                    channel: ReleaseChannel::Canary,
                    installed: false,
                },
            },
            Response::Linked {
                ok: true,
                link: LinkAnswer {
                    answer: "v=0".into(),
                    fingerprint: "sha-256 AB".into(),
                },
            },
            Response::error("no Rollback snapshot"),
            Response::CanaryConvex {
                ok: true,
                canary_convex_site_url: None,
            },
            Response::CanaryConvex {
                ok: true,
                canary_convex_site_url: Some("https://canary-convex.example.site".into()),
            },
            Response::ClockSync {
                ok: true,
                clock_sync: crate::ClockSync::NotSynchronized,
            },
            Response::ZigbeeCoordinator {
                ok: true,
                zigbee_coordinator: Some(crate::ZigbeeCoordinator::NotFound),
            },
            Response::ZigbeeCoordinator {
                ok: true,
                zigbee_coordinator: None,
            },
        ];
        for answer in answers {
            let line = serde_json::to_string(&answer).unwrap();
            assert_eq!(
                serde_json::from_str::<Response>(&line).unwrap(),
                answer,
                "{line}"
            );
        }
    }

    #[test]
    fn each_request_reaches_its_operation() {
        let fake = Fake::default();

        assert_eq!(
            handle_line(r#"{"op":"status"}"#, &fake),
            Response::Status {
                ok: true,
                status: status()
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"localStatus"}"#, &fake),
            Response::Status {
                ok: true,
                status: local_status()
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"maintenance"}"#, &fake),
            Response::Maintenance {
                ok: true,
                maintenance: true
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"install"}"#, &fake),
            Response::Started {
                ok: true,
                started: true
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"install","platformVersion":"0.1.2"}"#, &fake),
            Response::Started {
                ok: true,
                started: true
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"rollback"}"#, &fake),
            Response::Error {
                ok: false,
                error: "no Rollback snapshot".into(),
                reason: None,
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"installOsRelease"}"#, &fake),
            Response::Started {
                ok: true,
                started: true
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"switchChannel","channel":"canary"}"#, &fake),
            Response::Switched {
                ok: true,
                switch: SwitchOutcome {
                    channel: ReleaseChannel::Canary,
                    installed: false
                }
            }
        );
        assert_eq!(
            handle_line(
                r#"{"op":"openLink","client":"access-client-1","offer":"v=0"}"#,
                &fake
            ),
            Response::Linked {
                ok: true,
                link: LinkAnswer {
                    answer: "v=0".into(),
                    fingerprint: "sha-256 AB".into()
                }
            }
        );
        assert_eq!(
            handle_line(r#"{"op":"clockSync"}"#, &fake),
            Response::ClockSync {
                ok: true,
                clock_sync: crate::ClockSync::Synchronized
            }
        );
        assert_eq!(
            *fake.calls.lock().unwrap(),
            [
                "status",
                "localStatus",
                "maintenance",
                "install",
                "install:0.1.2",
                "rollback",
                "installOsRelease",
                "switch:canary",
                "openLink:access-client-1",
                "clockSync"
            ]
        );
    }

    #[test]
    fn an_unknown_request_or_channel_does_nothing() {
        let fake = Fake::default();
        for line in [
            "",
            "not json",
            r#"{"op":"reboot"}"#,
            r#"{"op":"switchChannel","channel":"beta"}"#,
        ] {
            assert!(matches!(
                handle_line(line, &fake),
                Response::Error { ok: false, .. }
            ));
        }
        assert!(fake.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn the_socket_answers_one_line_per_connection() {
        let dir = std::path::Path::new("/tmp").join(format!(
            "nemu-sock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos()
        ));
        let socket = dir.join("run/updater.sock");
        // SAFETY: `getuid` takes no arguments and cannot fail.
        let uid = unsafe { libc::getuid() };
        let listener = bind(&socket, uid).expect("bind");
        let ops: Arc<dyn UpdaterOps> = Arc::new(Fake::default());
        std::thread::spawn(move || serve(listener, ops));

        let mut stream = UnixStream::connect(&socket).expect("connect");
        stream.write_all(b"{\"op\":\"status\"}\n").unwrap();
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).unwrap();
        let value: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(value["ok"], true);
        assert_eq!(value["status"]["platformVersion"], "0.1.1");
        assert_eq!(value["status"]["channel"], "stable");
        assert_eq!(
            value["status"]["availableRelease"]["platformVersion"],
            "0.1.2"
        );
        assert_eq!(
            value["status"]["availableRelease"]["releaseNotes"],
            "- Faster pairing"
        );

        let mode = std::fs::metadata(&socket).unwrap();
        assert_eq!(
            std::os::unix::fs::PermissionsExt::mode(&mode.permissions()) & 0o777,
            0o600
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    mod clock {
        use serde_json::json;

        use super::super::handle_line;
        use crate::ClockSync;
        use crate::test_support::*;

        #[test]
        fn the_clock_sync_request_answers_the_hosts_ntp_status() {
            let home = TempHome::new();
            let daemon = FakeDaemon::reader(home.path());
            let answer =
                || serde_json::to_value(handle_line(r#"{"op":"clockSync"}"#, &daemon)).unwrap();

            for (host, wire) in [
                (ClockSync::Synchronized, "synchronized"),
                (ClockSync::NotSynchronized, "notSynchronized"),
                (ClockSync::Unknown, "unknown"),
            ] {
                *daemon.world.clock_sync.lock().unwrap() = host;
                assert_eq!(answer(), json!({"ok": true, "clockSync": wire}));
            }
        }

        #[test]
        fn the_zigbee_coordinator_request_answers_what_is_attached() {
            let home = TempHome::new();
            let daemon = FakeDaemon::reader(home.path());
            let answer = || {
                serde_json::to_value(handle_line(r#"{"op":"zigbeeCoordinator"}"#, &daemon)).unwrap()
            };
            let by_id = home.path().join("dev/serial/by-id");
            std::fs::create_dir_all(&by_id).unwrap();

            for (plugged_in, wire) in [
                (None, "notFound"),
                (Some("usb-stick"), "found"),
                (Some("usb-console"), "unclear"),
            ] {
                if let Some(name) = plugged_in {
                    std::fs::write(by_id.join(name), "").unwrap();
                }
                assert_eq!(answer(), json!({"ok": true, "zigbeeCoordinator": wire}));
            }
        }
    }

    mod updates {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        use serde_json::{Value, json};

        use super::super::{UpdaterOps, handle_line};
        use crate::test_support::*;

        fn local_status(daemon: &dyn UpdaterOps) -> Value {
            let response = handle_line(r#"{"op":"localStatus"}"#, daemon);
            serde_json::to_value(response).unwrap()["status"].clone()
        }

        fn every_service_changes() -> FakeHost {
            let services = pinned_services(9)
                .into_iter()
                .enumerate()
                .map(|(index, mut service)| {
                    service.digest = digest(0x40 + index as u8);
                    service
                })
                .collect();
            host_for(signed_with(
                &release_manifest(services, false),
                &release_signing_key(),
            ))
        }

        struct Driven {
            home: TempHome,
            world: Arc<World>,
            seen: Arc<Mutex<Vec<Value>>>,
        }

        impl Driven {
            fn new() -> Self {
                let home = TempHome::new();
                seed_home(home.path());
                let world = Arc::new(World::new(home.path()));
                *world.services.lock().unwrap() = running_like_release(3);
                let seen = Arc::new(Mutex::new(Vec::new()));
                let reader = FakeDaemon::reader(home.path());
                let record = Arc::clone(&seen);
                *world.observer.lock().unwrap() = Some(Box::new(move || {
                    record.lock().unwrap().push(local_status(&reader));
                }));
                Self { home, world, seen }
            }

            fn daemon(&self, host: FakeHost) -> FakeDaemon {
                FakeDaemon::new(self.home.path(), Arc::clone(&self.world), host)
            }

            fn updates(&self) -> Vec<Value> {
                let mut updates: Vec<Value> = Vec::new();
                for status in self.seen.lock().unwrap().iter() {
                    let update = status["update"].clone();
                    if !update.is_null() && updates.last() != Some(&update) {
                        updates.push(update);
                    }
                }
                updates
            }
        }

        fn steps_seen(updates: &[Value]) -> Vec<String> {
            let mut steps: Vec<String> = Vec::new();
            for update in updates {
                let step = update["step"].as_str().unwrap().to_string();
                if steps.last() != Some(&step) {
                    steps.push(step);
                }
            }
            steps
        }

        fn progress_in(updates: &[Value], step: &str) -> Vec<(u64, u64)> {
            updates
                .iter()
                .filter(|update| update["step"] == step)
                .map(|update| {
                    (
                        update["stepProgress"]["done"].as_u64().unwrap(),
                        update["stepProgress"]["total"].as_u64().unwrap(),
                    )
                })
                .collect()
        }

        fn rises_from_zero(progress: &[(u64, u64)]) -> bool {
            progress.len() > 1
                && progress.windows(2).all(|pair| pair[0].0 < pair[1].0)
                && progress.first().is_some_and(|(done, _)| *done == 0)
        }

        fn ends_full(progress: &[(u64, u64)]) -> bool {
            progress
                .last()
                .is_some_and(|(done, total)| done == total && *total > 0)
        }

        #[test]
        fn an_install_reports_its_steps_in_order_with_rising_progress() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());

            handle_line(r#"{"op":"install"}"#, &daemon);

            let updates = driven.updates();
            assert_eq!(
                steps_seen(&updates),
                ["preparing", "installing", "checkingHealth"]
            );
            for update in &updates {
                assert_eq!(update["kind"], "install");
                assert_eq!(
                    update["steps"],
                    json!(["preparing", "installing", "checkingHealth"])
                );
                assert_eq!(update["targetPlatformVersion"], "0.4.10");
                assert_eq!(update["previousPlatformVersion"], "0.4.9");
                assert_eq!(update["stuck"], false);
            }
            for step in ["preparing", "installing", "checkingHealth"] {
                let progress = progress_in(&updates, step);
                assert!(rises_from_zero(&progress), "{step}: {progress:?}");
            }
            assert!(ends_full(&progress_in(&updates, "preparing")));
            assert_eq!(
                progress_in(&updates, "installing"),
                [(0, 6), (1, 6), (2, 6), (3, 6), (4, 6), (5, 6)]
            );
            assert_eq!(
                progress_in(&updates, "checkingHealth"),
                (0..60).map(|second| (second, 60)).collect::<Vec<_>>()
            );

            let after = local_status(&daemon);
            assert_eq!(after["update"], Value::Null);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(
                after["lastUpdateResult"],
                json!({"outcome": "installed", "platformVersion": "0.4.10"})
            );
        }

        fn core_down() -> crate::install::HealthView {
            let mut down = healthy();
            down.postgres_ok = false;
            down
        }

        fn steps_of_kind(updates: &[Value], kind: &str) -> Vec<String> {
            let of_kind: Vec<Value> = updates
                .iter()
                .filter(|update| update["kind"] == kind)
                .cloned()
                .collect();
            steps_seen(&of_kind)
        }

        #[test]
        fn health_gate_seconds_restart_when_a_service_flaps() {
            let driven = Driven::new();
            let mut zigbee_down = healthy();
            zigbee_down.zigbee_online = false;
            *driven.world.during.lock().unwrap() =
                vec![(0, healthy()), (20, zigbee_down), (22, healthy())];
            let daemon = driven.daemon(every_service_changes());

            handle_line(r#"{"op":"install"}"#, &daemon);

            let expected: Vec<(u64, u64)> =
                (0..20).chain(0..60).map(|second| (second, 60)).collect();
            assert_eq!(progress_in(&driven.updates(), "checkingHealth"), expected);
            assert_eq!(
                local_status(&daemon)["lastUpdateResult"]["outcome"],
                "installed"
            );
        }

        #[test]
        fn a_failed_health_gate_becomes_a_rollback_and_ends_rolled_back() {
            let driven = Driven::new();
            *driven.world.during.lock().unwrap() = vec![(0, core_down()), (700, healthy())];
            let daemon = driven.daemon(every_service_changes());

            handle_line(r#"{"op":"install"}"#, &daemon);

            let updates = driven.updates();
            assert_eq!(
                steps_of_kind(&updates, "install"),
                ["preparing", "installing", "checkingHealth"]
            );
            assert_eq!(
                steps_of_kind(&updates, "rollback"),
                ["rollingBack", "checkingHealth"]
            );
            let first_rollback = updates
                .iter()
                .position(|update| update["kind"] == "rollback")
                .unwrap();
            assert!(
                updates[first_rollback..]
                    .iter()
                    .all(|update| update["kind"] == "rollback")
            );
            let rollback = &updates[first_rollback];
            assert_eq!(rollback["steps"], json!(["rollingBack", "checkingHealth"]));
            assert_eq!(rollback["targetPlatformVersion"], "0.4.9");
            assert_eq!(rollback["previousPlatformVersion"], "0.4.10");
            assert_eq!(rollback["reason"], "healthCheckFailed");
            let restoring = progress_in(&updates, "rollingBack");
            assert!(rises_from_zero(&restoring), "{restoring:?}");
            assert!(ends_full(&restoring));

            let after = local_status(&daemon);
            assert_eq!(after["update"], Value::Null);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(
                after["lastUpdateResult"],
                json!({"outcome": "rolledBack", "reason": "healthCheckFailed"})
            );
        }

        #[test]
        fn an_owner_rollback_ends_rolled_back_as_owner_requested() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());
            handle_line(r#"{"op":"install"}"#, &daemon);
            driven.seen.lock().unwrap().clear();

            handle_line(r#"{"op":"rollback"}"#, &daemon);

            let updates = driven.updates();
            assert_eq!(steps_seen(&updates), ["rollingBack", "checkingHealth"]);
            for update in &updates {
                assert_eq!(update["kind"], "rollback");
                assert_eq!(update["targetPlatformVersion"], "0.4.9");
                assert_eq!(update["previousPlatformVersion"], "0.4.10");
            }
            assert_eq!(
                local_status(&daemon)["lastUpdateResult"],
                json!({"outcome": "rolledBack", "reason": "ownerRequested"})
            );
        }

        #[test]
        fn a_stuck_rollback_reports_stuck_until_a_retry_finishes_it() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());
            handle_line(r#"{"op":"install"}"#, &daemon);
            *driven.world.during.lock().unwrap() = vec![(0, core_down())];

            handle_line(r#"{"op":"rollback"}"#, &daemon);

            let stuck = local_status(&daemon);
            assert_eq!(stuck["update"]["kind"], "rollback");
            assert_eq!(stuck["update"]["stuck"], true);
            assert_eq!(stuck["rollbackStuck"], true);
            assert_eq!(stuck["maintenanceMode"], true);
            assert_eq!(
                stuck["lastUpdateResult"],
                json!({"outcome": "rollbackStuck"})
            );

            *driven.world.during.lock().unwrap() = vec![(0, healthy())];
            daemon.hourly();

            let after = local_status(&daemon);
            assert_eq!(after["update"], Value::Null);
            assert_eq!(after["rollbackStuck"], false);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(
                after["lastUpdateResult"],
                json!({"outcome": "rolledBack", "reason": "ownerRequested"})
            );
        }

        #[test]
        fn a_finished_rollback_left_in_maintenance_without_a_result_reports_it() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());
            handle_line(r#"{"op":"install"}"#, &daemon);
            let record = driven.home.path().join("updater/update.json");
            let left = Arc::new(Mutex::new(None));
            let keep = Arc::clone(&left);
            let open = record.clone();
            *driven.world.observer.lock().unwrap() = Some(Box::new(move || {
                *keep.lock().unwrap() = std::fs::read(&open).ok();
            }));
            handle_line(r#"{"op":"rollback"}"#, &daemon);
            *driven.world.observer.lock().unwrap() = None;
            std::fs::write(record, left.lock().unwrap().take().unwrap()).unwrap();
            std::fs::remove_file(driven.home.path().join("updater/update-result.json")).unwrap();
            std::fs::write(driven.home.path().join("updater/maintenance"), b"1\n").unwrap();

            daemon.hourly();

            let after = local_status(&daemon);
            assert_eq!(after["update"], Value::Null);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(
                after["lastUpdateResult"],
                json!({"outcome": "rolledBack", "reason": "ownerRequested"})
            );
        }

        #[test]
        fn an_update_record_left_after_maintenance_ended_reports_no_update() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());
            let left = Arc::new(Mutex::new(None));
            let reader = FakeDaemon::reader(driven.home.path());
            let keep = Arc::clone(&left);
            let record = driven.home.path().join("updater/update.json");
            *driven.world.observer.lock().unwrap() = Some(Box::new(move || {
                if local_status(&reader)["update"]["step"] == "checkingHealth" {
                    *keep.lock().unwrap() = std::fs::read(&record).ok();
                }
            }));
            handle_line(r#"{"op":"install"}"#, &daemon);
            std::fs::write(
                driven.home.path().join("updater/update.json"),
                left.lock().unwrap().clone().unwrap(),
            )
            .unwrap();

            let after = local_status(&daemon);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(after["update"], Value::Null);
            assert!(!crate::lan_status::lan_status(driven.home.path()).updating);
        }

        #[test]
        fn the_update_result_outlives_a_restart_until_the_next_update_starts() {
            let driven = Driven::new();
            let daemon = driven.daemon(every_service_changes());
            handle_line(r#"{"op":"install"}"#, &daemon);

            let restarted = FakeDaemon::reader(driven.home.path());
            assert_eq!(
                local_status(&restarted)["lastUpdateResult"],
                json!({"outcome": "installed", "platformVersion": "0.4.10"})
            );

            driven.seen.lock().unwrap().clear();
            handle_line(r#"{"op":"rollback"}"#, &daemon);

            let during = driven.seen.lock().unwrap().clone();
            assert!(!during.is_empty());
            assert!(
                during
                    .iter()
                    .all(|status| status["lastUpdateResult"].is_null())
            );
            assert_eq!(
                local_status(&restarted)["lastUpdateResult"]["outcome"],
                "rolledBack"
            );
        }

        fn matter_changes(platform_version: &str, matter: u8) -> FakeHost {
            let mut manifest = release_manifest(pinned_services(matter), false);
            manifest.platform_version = platform_version.to_string();
            host_for(signed_with(&manifest, &release_signing_key()))
        }

        fn host_log(world: &World) -> Vec<String> {
            world.log.lock().unwrap().clone()
        }

        #[test]
        fn every_changed_image_is_pulled_before_maintenance_mode_starts() {
            let driven = Driven::new();
            *driven.world.missing_images.lock().unwrap() = vec![digest(9)];
            let daemon = driven.daemon(matter_changes("0.4.10", 9));

            handle_line(r#"{"op":"install"}"#, &daemon);

            let log = host_log(&driven.world);
            let pulls: Vec<&String> = log.iter().filter(|op| op.starts_with("pull ")).collect();
            assert_eq!(
                pulls,
                [&format!(
                    "pull example/nemu-matter@{} maintenance=false snapshot=false generation=1",
                    digest(9)
                )]
            );
            let pulled = log.iter().position(|op| op.starts_with("pull ")).unwrap();
            let quiesced = log
                .iter()
                .position(|op| op.starts_with("quiesce "))
                .unwrap();
            assert!(pulled < quiesced, "{log:?}");
            assert_eq!(
                driven.world.recreated_services(),
                ["mosquitto", "nemu-matter"]
            );
            assert_eq!(
                local_status(&daemon)["lastUpdateResult"],
                json!({"outcome": "installed", "platformVersion": "0.4.10"})
            );
        }

        #[test]
        fn a_failed_pull_refuses_the_release_before_maintenance_mode() {
            let driven = Driven::new();
            handle_line(
                r#"{"op":"install"}"#,
                &driven.daemon(matter_changes("0.4.10", 9)),
            );
            let before = local_status(&FakeDaemon::reader(driven.home.path()));
            driven.world.log.lock().unwrap().clear();
            driven.seen.lock().unwrap().clear();
            driven.world.pull_failures.store(1, Ordering::SeqCst);
            let daemon = driven.daemon(matter_changes("0.4.11", 10));

            handle_line(r#"{"op":"install"}"#, &daemon);

            let log = host_log(&driven.world);
            assert!(
                log.iter().all(|op| op.contains("maintenance=false")),
                "{log:?}"
            );
            assert!(!log.iter().any(|op| op.starts_with("quiesce ")), "{log:?}");
            assert!(driven.updates().is_empty());
            let after = local_status(&daemon);
            assert_eq!(after["update"], Value::Null);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(after["lastUpdateResult"], before["lastUpdateResult"]);
            assert_eq!(after["platformVersion"], "0.4.10");
        }

        #[test]
        fn a_rollback_downloads_a_previous_image_that_was_pruned() {
            let driven = Driven::new();
            let daemon = driven.daemon(matter_changes("0.4.10", 9));
            handle_line(r#"{"op":"install"}"#, &daemon);
            *driven.world.missing_images.lock().unwrap() = vec![digest(3)];

            handle_line(r#"{"op":"rollback"}"#, &daemon);

            let after = local_status(&daemon);
            assert_eq!(after["rollbackStuck"], false);
            assert_eq!(after["maintenanceMode"], false);
            assert_eq!(after["platformVersion"], "0.4.9");
            assert_eq!(
                after["lastUpdateResult"],
                json!({"outcome": "rolledBack", "reason": "ownerRequested"})
            );
            assert!(driven.world.missing_images.lock().unwrap().is_empty());
        }

        #[test]
        fn status_reports_the_same_update_fields_as_local_status() {
            let driven = Driven::new();
            let compared = Arc::new(Mutex::new(0));
            let reader = FakeDaemon::reader(driven.home.path());
            let count = Arc::clone(&compared);
            *driven.world.observer.lock().unwrap() = Some(Box::new(move || {
                let local = local_status(&reader);
                let response = handle_line(r#"{"op":"status"}"#, &reader);
                let full = serde_json::to_value(response).unwrap()["status"].clone();
                for field in [
                    "update",
                    "lastUpdateResult",
                    "maintenanceMode",
                    "rollbackStuck",
                ] {
                    assert_eq!(full[field], local[field], "{field}");
                }
                if !local["update"].is_null() {
                    *count.lock().unwrap() += 1;
                }
            }));
            let daemon = driven.daemon(every_service_changes());

            handle_line(r#"{"op":"install"}"#, &daemon);

            assert!(*compared.lock().unwrap() > 0);
            let response = handle_line(r#"{"op":"status"}"#, &daemon);
            let full = serde_json::to_value(response).unwrap()["status"].clone();
            assert_eq!(full["lastUpdateResult"]["outcome"], "installed");
        }
    }

    mod links {
        use std::time::Duration;

        use nemu_local_link::EndpointConfig;
        use serde_json::{Value, json};

        use super::super::{HostOps, handle_line};
        use crate::link::UpdaterLinks;
        use crate::test_browser::Browser;
        use crate::test_support::*;

        fn loopback_links(home: &std::path::Path) -> UpdaterLinks {
            UpdaterLinks::start(
                home,
                EndpointConfig {
                    bind: vec!["127.0.0.1:0".parse().unwrap()],
                    ..EndpointConfig::default()
                },
            )
            .unwrap()
        }

        async fn open_link(ops: HostOps, client: &str, offer: &str) -> (HostOps, Value) {
            let line = json!({ "op": "openLink", "client": client, "offer": offer }).to_string();
            tokio::task::spawn_blocking(move || {
                let response = handle_line(&line, &ops);
                (ops, serde_json::to_value(response).unwrap())
            })
            .await
            .unwrap()
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn an_offer_through_the_socket_gets_a_host_only_link_serving_the_status_body() {
            let home = TempHome::new();
            seed_home(home.path());
            let ops = HostOps::new(home.path()).with_links(loopback_links(home.path()));
            let mut browser = Browser::offer().await;

            let (_ops, response) = open_link(ops, "access-client-1", &browser.offer).await;

            assert_eq!(response["ok"], true, "{response}");
            let answer = response["link"]["answer"].as_str().unwrap();
            let fingerprint = response["link"]["fingerprint"].as_str().unwrap();
            assert!(answer.contains(&format!("a=fingerprint:{fingerprint}")));
            let candidates: Vec<&str> = answer
                .lines()
                .filter(|line| line.starts_with("a=candidate:"))
                .collect();
            assert!(!candidates.is_empty(), "{answer}");
            for candidate in candidates {
                assert!(candidate.contains(" typ host"), "{candidate}");
            }

            assert!(browser.opens_with(answer, Duration::from_secs(15)).await);
            browser.send(br#"{"type":"status","read":7}"#).await;
            let body: Value = serde_json::from_slice(&browser.recv().await).unwrap();
            assert_eq!(
                body,
                json!({ "read": 7, "updating": false, "kind": null, "step": null, "stepProgress": null })
            );
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_browser_whose_offer_did_not_come_through_the_socket_gets_no_link() {
            let home = TempHome::new();
            seed_home(home.path());
            let ops = HostOps::new(home.path()).with_links(loopback_links(home.path()));
            let through_core = Browser::offer().await;
            let (_ops, response) = open_link(ops, "access-client-1", &through_core.offer).await;
            let answer = response["link"]["answer"].as_str().unwrap().to_string();

            let mut outsider = Browser::offer().await;

            assert!(!outsider.opens_with(&answer, Duration::from_secs(5)).await);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn without_its_link_endpoint_the_updater_refuses_an_offer() {
            let home = TempHome::new();
            seed_home(home.path());
            let browser = Browser::offer().await;

            let (_ops, response) =
                open_link(HostOps::new(home.path()), "access-client-1", &browser.offer).await;

            assert_eq!(response["ok"], false, "{response}");
        }
    }
}
