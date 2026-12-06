use std::path::{Path, PathBuf};

use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};

mod bootstrap;
mod build_identity;
mod channel;
mod clock_sync;
mod daemon;
#[cfg(any(test, feature = "test-support"))]
pub mod fakes;
mod host;
mod host_binary;
mod host_lock;
mod install;
mod lan_status;
mod link;
mod manifest;
mod publish;
mod retired_lan_tls;
mod rollback;
mod supervise;
#[cfg(test)]
mod test_browser;
#[cfg(test)]
mod test_support;
mod update;
mod version;
mod wrapper;

pub use bootstrap::{BootstrapError, BootstrapOutcome, bootstrap};
pub use channel::{
    ChannelError, ChannelSwitch, canary_convex_site_url_of, save_channel, switch_channel,
};
pub use clock_sync::{ClockSync, ClockSyncSource, KernelClockSync};
pub use daemon::{
    DEFAULT_CLIENT_UID, EXIT_RESTART_FOR_BINARY, HostOps, Request, Response, SOCKET_PATH,
    SwitchOutcome, UpdaterOps, bind as bind_control_socket, handle_line,
    serve as serve_control_socket,
};
pub use host::{
    DEFAULT_RELEASE_BASE_URL, DirectoryManifestHost, DockerComposeRuntime, HttpCoreHealth,
    RemoteManifestHost, SystemClock, load_release_key, run_install, run_rollback,
    run_switch_channel, with_host_env,
};
pub use host_binary::HostBinary;
pub use host_lock::{HOST_LOCK_FILE, HostJob, HostLock, HostLockError};
pub use install::{
    Clock, ContainerRuntime, CoreHealth, HealthView, ImagePull, RunningService, UpdaterArch,
    hourly_check, maintenance_mode, set_maintenance_flag,
};
pub use lan_status::{LAN_STATUS_PORT, LanStatus, lan_status, spawn as spawn_lan_status};
pub use link::{LinkAnswer, UpdaterLinks, endpoint_config as link_endpoint_config};
pub use retired_lan_tls::delete as delete_retired_lan_tls;
pub use supervise::{VERSION_BANNER, run as run_wrapper};
pub use update::{RollbackReason, StepProgress, Update, UpdateKind, UpdateResult, UpdateStep};

pub use manifest::{
    ManifestError, ManifestHost, ManifestHostError, MissingManifestHost, RELEASE_SERVICES,
    ReleaseManifest, ServiceImage, SettingMigration, SignedReleaseManifest, StackFile,
    UpdaterBinaries, manifest_signing_bytes, sign_manifest, verify_manifest,
};

pub use publish::{
    BuildInputs, ChannelVersions, CutRelease, HostBinaries, ImageTag, PublishAction,
    PublishDecision, PublishError, PublishPlan, PublishRequest, PublishSource, ReleaseRequest,
    ResolvedService, decide, plan_publish, signing_key_from_base64,
};

use version::PlatformVersion;

/// Home data file under the Controller directory. A Release may replace stack
/// files; it does not replace this file.
pub const INSTALLED_RELEASE_FILE: &str = "updater/installed-release.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReleaseChannel {
    Stable,
    Canary,
}

impl ReleaseChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Canary => "canary",
        }
    }
}

/// The verified Release the Home could install now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableRelease {
    pub platform_version: String,
    /// From the signed manifest. `None` when it was published without notes.
    pub release_notes: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseStatus {
    pub platform_version: String,
    pub channel: ReleaseChannel,
    pub newer_release_available: bool,
    /// Present exactly when `newer_release_available` is true.
    pub available_release: Option<AvailableRelease>,
    /// True while an install or rollback holds maintenance.
    pub maintenance_mode: bool,
    /// True when a Rollback snapshot is on disk. It stays until the next Release
    /// replaces it.
    pub rollback_snapshot_available: bool,
    /// True when a rollback could not finish. Maintenance stays until a later
    /// rollback retry, and the failed Release is not applied again.
    pub rollback_stuck: bool,
    /// The Update running now.
    #[serde(default)]
    pub update: Option<Update>,
    /// How the last Update ended, until the next one starts.
    #[serde(default)]
    pub last_update_result: Option<UpdateResult>,
    /// The Canary Convex site URL from the last verified Canary manifest.
    /// Always `None` on Stable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canary_convex_site_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StoredRelease {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<ReleaseChannel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_version: Option<String>,
    /// Home data. A Release does not overwrite this. Missing means one hour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hourly_check_seconds: Option<u64>,
    /// Unix seconds of the last hourly check. Missing means the check is due.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_hourly_check: Option<u64>,
    /// Digests of the Release that was committed. A failed gate does not write these.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub services: Vec<crate::manifest::ServiceImage>,
    /// Build identity of the committed Release. An Updater older than 0.1.3
    /// ignores this, and drops it when it writes the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_identity: Option<String>,
    /// Platform version left by a rollback. The snapshot copy of this file does
    /// not carry it; rollback writes it again after that copy is restored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declined_platform_version: Option<String>,
    /// From the last verified manifest of the stored channel, while it is
    /// Canary. An Updater older than this field drops it when it writes the
    /// file; the next verified manifest restores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canary_convex_site_url: Option<String>,
}

/// The Canary Convex site URL a verified manifest of `channel` gives the
/// Home. Stable never has one, whatever its manifest says.
pub(crate) fn canary_convex_on(
    channel: ReleaseChannel,
    manifest: &ReleaseManifest,
) -> Option<String> {
    match channel {
        ReleaseChannel::Canary => manifest::canary_convex_site_url(manifest),
        ReleaseChannel::Stable => None,
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum StatusError {
    #[error("the installed Platform version is not stored")]
    PlatformVersionMissing,
    #[error("could not read installed Release home data: {0}")]
    Read(String),
    #[error("could not store installed Release home data: {0}")]
    Write(String),
    #[error("could not fetch the release manifest: {0}")]
    Manifest(String),
}

/// Orders two Platform versions by semver precedence. `None` when either is
/// not a Platform version.
pub fn compare_platform_versions(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    Some(PlatformVersion::parse(a)?.cmp(&PlatformVersion::parse(b)?))
}

/// The installed Release home data. `None` before the first install.
pub fn installed_release(controller_dir: &Path) -> Result<Option<StoredRelease>, StatusError> {
    read_stored_release(controller_dir)
}

pub fn installed_release_path(controller_dir: &Path) -> PathBuf {
    controller_dir.join(INSTALLED_RELEASE_FILE)
}

pub(crate) fn read_stored_release(
    controller_dir: &Path,
) -> Result<Option<StoredRelease>, StatusError> {
    let path = installed_release_path(controller_dir);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|error| StatusError::Read(error.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|error| StatusError::Read(error.to_string()))
}

pub(crate) fn write_stored_release(
    controller_dir: &Path,
    stored: &StoredRelease,
) -> Result<(), StatusError> {
    let path = installed_release_path(controller_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| StatusError::Write(error.to_string()))?;
    }
    let bytes =
        serde_json::to_vec_pretty(stored).map_err(|error| StatusError::Write(error.to_string()))?;
    std::fs::write(path, bytes).map_err(|error| StatusError::Write(error.to_string()))
}

/// Reports the installed Release and whether the stored channel has a newer one.
///
/// A newer Release is a verified manifest on that channel that
/// `release_is_eligible` accepts. Otherwise it is [`local_status`].
/// The `release_key` is the release-signing public key, not the
/// Controller identity key. `:canary` and `:latest` are not consulted.
/// Verification failure leaves Home data and stack files unchanged.
pub fn status(
    controller_dir: &Path,
    manifests: &dyn ManifestHost,
    release_key: Option<&VerifyingKey>,
    arch: UpdaterArch,
) -> Result<ReleaseStatus, StatusError> {
    let (stored, mut report) = installed_status(controller_dir)?;
    report.available_release = newer_manifest_on_channel(
        controller_dir,
        manifests,
        report.channel,
        &stored,
        release_key,
        arch,
    )?;
    report.newer_release_available = report.available_release.is_some();
    Ok(report)
}

/// Reports the installed Release without reaching the network, so it never
/// offers a newer one.
///
/// A Home with no stored channel is recorded as Stable. The Platform version
/// is whatever Home data already holds; this does not invent one.
pub fn local_status(controller_dir: &Path) -> Result<ReleaseStatus, StatusError> {
    installed_status(controller_dir).map(|(_, report)| report)
}

fn installed_status(controller_dir: &Path) -> Result<(StoredRelease, ReleaseStatus), StatusError> {
    let mut stored = read_stored_release(controller_dir)?.unwrap_or_default();
    if stored.channel.is_none() {
        stored.channel = Some(ReleaseChannel::Stable);
        write_stored_release(controller_dir, &stored)?;
    }
    let channel = stored.channel.unwrap_or(ReleaseChannel::Stable);
    let Some(platform_version) = stored
        .platform_version
        .clone()
        .filter(|version| !version.trim().is_empty())
    else {
        return Err(StatusError::PlatformVersionMissing);
    };
    let report = ReleaseStatus {
        platform_version,
        channel,
        newer_release_available: false,
        available_release: None,
        maintenance_mode: install::maintenance_mode(controller_dir),
        rollback_snapshot_available: install::snapshot_kept(controller_dir),
        rollback_stuck: rollback::rollback_stuck(controller_dir),
        update: update::current_in_maintenance(controller_dir),
        last_update_result: update::last_result(controller_dir),
        canary_convex_site_url: stored
            .canary_convex_site_url
            .clone()
            .filter(|_| channel == ReleaseChannel::Canary),
    };
    Ok((stored, report))
}

fn newer_manifest_on_channel(
    controller_dir: &Path,
    manifests: &dyn ManifestHost,
    channel: ReleaseChannel,
    stored: &StoredRelease,
    release_key: Option<&VerifyingKey>,
    arch: UpdaterArch,
) -> Result<Option<AvailableRelease>, StatusError> {
    let Some(release_key) = release_key else {
        return Ok(None);
    };
    let Some(bytes) = manifests
        .fetch(channel)
        .map_err(|error| StatusError::Manifest(error.to_string()))?
    else {
        return Ok(None);
    };
    Ok(verify_manifest(&bytes, release_key)
        .ok()
        .filter(|manifest| release_is_eligible(controller_dir, stored, manifest, arch))
        .map(|manifest| AvailableRelease {
            platform_version: manifest.platform_version,
            release_notes: manifest.release_notes,
        }))
}

/// The one rule for status, the hourly check, an Owner install, and a channel
/// switch. The Release must be newer than the installed version and than a
/// version the Home declined, and must not carry a build the Home declined.
/// A Home running a Release candidate does not take a Hotfix Release, which
/// may be older code than the candidate.
pub(crate) fn release_is_eligible(
    controller_dir: &Path,
    stored: &StoredRelease,
    manifest: &ReleaseManifest,
    arch: UpdaterArch,
) -> bool {
    let parse = |version: &Option<String>| version.as_deref().and_then(PlatformVersion::parse);
    let (Some(next), Some(installed)) = (
        PlatformVersion::parse(&manifest.platform_version),
        parse(&stored.platform_version),
    ) else {
        return false;
    };
    let newer_than_declined = stored.declined_platform_version.is_none()
        || parse(&stored.declined_platform_version).is_some_and(|declined| next > declined);
    next > installed
        && newer_than_declined
        && !(manifest.hotfix && installed.is_candidate())
        && !build_identity::build_identity(manifest, arch)
            .is_some_and(|build| build_identity::build_is_declined(controller_dir, &build))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as BASE64;
    use ed25519_dalek::SigningKey;

    use super::{
        ManifestHost, ManifestHostError, MissingManifestHost, RELEASE_SERVICES, ReleaseChannel,
        ReleaseManifest, ServiceImage, SettingMigration, StackFile, StatusError, UpdaterArch,
        UpdaterBinaries, installed_release_path, local_status, sign_manifest, status,
    };

    struct TempHome(PathBuf);

    impl TempHome {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let path = std::env::temp_dir().join(format!("nemu-updater-{nanos}-{n}"));
            fs::create_dir_all(&path).expect("temp home");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct FakeHost {
        manifests: Vec<(ReleaseChannel, Vec<u8>)>,
        tags: Vec<(String, String)>,
    }

    impl ManifestHost for FakeHost {
        fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
            Ok(self
                .manifests
                .iter()
                .find(|(stored, _)| *stored == channel)
                .map(|(_, bytes)| bytes.clone()))
        }

        fn image_tag(&self, reference: &str) -> Option<String> {
            self.tags
                .iter()
                .find(|(name, _)| name == reference)
                .map(|(_, digest)| digest.clone())
        }
    }

    fn release_signing_key() -> SigningKey {
        SigningKey::from_bytes(&[0x11; 32])
    }

    fn other_signing_key() -> SigningKey {
        SigningKey::from_bytes(&[0x22; 32])
    }

    fn digest(n: u8) -> String {
        format!("sha256:{n:064x}")
    }

    fn pinned_services() -> Vec<ServiceImage> {
        RELEASE_SERVICES
            .iter()
            .enumerate()
            .map(|(index, service)| ServiceImage {
                service: (*service).to_string(),
                image: format!("example/{service}"),
                digest: digest((index + 1) as u8),
            })
            .collect()
    }

    fn release_manifest(version: &str, services: Vec<ServiceImage>) -> ReleaseManifest {
        ReleaseManifest {
            platform_version: version.to_string(),
            services,
            stack_files: vec![
                StackFile {
                    path: "docker-compose.yml".to_string(),
                    contents: "name: nemu\nservices:\n  nemu-core:\n    image: example/nemu-core@sha256:pinned\n".to_string(),
                },
                StackFile {
                    path: "mosquitto/mosquitto.conf".to_string(),
                    contents: "listener 1883\nallow_anonymous false\n".to_string(),
                },
            ],
            migrations: vec![SettingMigration {
                key: "availability".to_string(),
                value: "enabled: true\n".to_string(),
            }],
            updater: UpdaterBinaries {
                amd64: BASE64.encode(b"amd64"),
                arm64: BASE64.encode(b"arm64"),
            },
            next_pin: None,
            release_notes: None,
            hotfix: false,
        }
    }

    fn signed(version: &str, services: Vec<ServiceImage>) -> Vec<u8> {
        sign_manifest(&release_manifest(version, services), &release_signing_key())
    }

    fn write_platform_version(home: &Path, platform_version: &str) {
        let path = installed_release_path(home);
        fs::create_dir_all(path.parent().expect("parent")).expect("updater dir");
        fs::write(
            &path,
            format!(r#"{{"platformVersion":"{platform_version}"}}"#),
        )
        .expect("write platform version");
    }

    fn write_installed(home: &Path, channel: &str, platform_version: &str) {
        let path = installed_release_path(home);
        fs::create_dir_all(path.parent().expect("parent")).expect("updater dir");
        fs::write(
            &path,
            format!(r#"{{"channel":"{channel}","platformVersion":"{platform_version}"}}"#),
        )
        .expect("write installed release");
    }

    fn write_stack_files(home: &Path) {
        fs::write(home.join("docker-compose.yml"), "services: {}\n").unwrap();
        fs::create_dir_all(home.join("mosquitto")).unwrap();
        fs::write(home.join("mosquitto/mosquitto.conf"), "listener 1883\n").unwrap();
        fs::create_dir_all(home.join("zigbee2mqtt")).unwrap();
        fs::write(
            home.join("zigbee2mqtt/configuration.yaml"),
            "serial:\n  port: /dev/ttyACM0\n",
        )
        .unwrap();
    }

    fn snapshot_home(home: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files = Vec::new();
        collect_files(home, home, &mut files);
        files.sort();
        files
    }

    fn collect_files(root: &Path, dir: &Path, files: &mut Vec<(String, Vec<u8>)>) {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap())
            .collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                collect_files(root, &path, files);
            } else {
                let relative = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                files.push((relative, fs::read(&path).unwrap()));
            }
        }
    }

    fn moved_tags() -> Vec<(String, String)> {
        vec![
            (
                "ghcr.io/zed-softworks-official/nemu-core:canary".to_string(),
                digest(0xab),
            ),
            (
                "ghcr.io/zed-softworks-official/nemu-core:latest".to_string(),
                digest(0xcd),
            ),
            (
                "ghcr.io/zed-softworks-official/nemu-matter:canary".to_string(),
                digest(0xab),
            ),
            (
                "ghcr.io/zed-softworks-official/nemu-matter:latest".to_string(),
                digest(0xcd),
            ),
        ]
    }

    fn read_status(
        home: &Path,
        host: &FakeHost,
        key: &SigningKey,
    ) -> Result<super::ReleaseStatus, StatusError> {
        let public = key.verifying_key();
        status(home, host, Some(&public), UpdaterArch::Amd64)
    }

    #[test]
    fn a_new_home_reports_stable_and_the_supplied_platform_version() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_platform_version(home.path(), "0.4.2");
        let host = FakeHost {
            manifests: Vec::new(),
            tags: Vec::new(),
        };

        let report = status(home.path(), &host, None, UpdaterArch::Amd64).expect("status");

        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert_eq!(report.platform_version, "0.4.2");
        assert!(!report.newer_release_available);

        let stored = fs::read_to_string(installed_release_path(home.path())).unwrap();
        assert!(stored.contains("stable"), "{stored}");
        assert!(stored.contains("0.4.2"), "{stored}");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("mosquitto/mosquitto.conf")).unwrap(),
            "listener 1883\n"
        );
        assert_eq!(
            fs::read_to_string(home.path().join("zigbee2mqtt/configuration.yaml")).unwrap(),
            "serial:\n  port: /dev/ttyACM0\n"
        );
        assert!(!stored.contains("docker-compose"));
        assert!(!stored.contains("mosquitto"));
        assert!(!stored.contains("zigbee"));
    }

    #[test]
    fn status_does_not_invent_a_platform_version() {
        let home = TempHome::new();
        write_stack_files(home.path());
        let key = release_signing_key();
        let host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.1.0", pinned_services()))],
            tags: Vec::new(),
        };

        let error = status(
            home.path(),
            &host,
            Some(&key.verifying_key()),
            UpdaterArch::Amd64,
        )
        .expect_err("missing platform version");
        assert_eq!(error, StatusError::PlatformVersionMissing);

        let stored = fs::read_to_string(installed_release_path(home.path())).unwrap();
        assert!(stored.contains("stable"), "{stored}");
        assert!(!stored.contains("0.1.0"), "{stored}");
        assert!(!stored.contains("0.2.2"), "{stored}");
        assert!(!stored.contains("platformVersion"), "{stored}");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
    }

    #[test]
    fn a_verified_newer_manifest_on_the_homes_channel_is_available() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "stable", "0.4.9");
        let before = snapshot_home(home.path());
        let host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.4.10", pinned_services()))],
            tags: Vec::new(),
        };

        let report = read_status(home.path(), &host, &release_signing_key()).expect("status");

        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert_eq!(report.platform_version, "0.4.9");
        assert!(report.newer_release_available);
        let available = report.available_release.expect("available");
        assert_eq!(available.platform_version, "0.4.10");
        assert_eq!(available.release_notes, None);
        assert_eq!(snapshot_home(home.path()), before);
    }

    #[test]
    fn the_local_status_reports_the_installed_release_and_offers_none() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "canary", "0.4.9");
        let before = snapshot_home(home.path());

        let report = local_status(home.path()).expect("local status");

        assert_eq!(report.channel, ReleaseChannel::Canary);
        assert_eq!(report.platform_version, "0.4.9");
        assert!(!report.newer_release_available);
        assert_eq!(report.available_release, None);
        assert_eq!(snapshot_home(home.path()), before);
    }

    #[test]
    fn the_local_status_does_not_invent_a_platform_version() {
        let home = TempHome::new();
        write_stack_files(home.path());

        let error = local_status(home.path()).expect_err("no platform version");

        assert_eq!(error, StatusError::PlatformVersionMissing);
    }

    #[test]
    fn the_available_release_carries_the_signed_release_notes() {
        let home = TempHome::new();
        write_installed(home.path(), "stable", "0.4.9");
        let mut manifest = release_manifest("0.4.10", pinned_services());
        manifest.release_notes = Some("- Faster pairing".to_string());
        let host = FakeHost {
            manifests: vec![(
                ReleaseChannel::Stable,
                sign_manifest(&manifest, &release_signing_key()),
            )],
            tags: Vec::new(),
        };

        let report = read_status(home.path(), &host, &release_signing_key()).expect("status");
        let available = report.available_release.expect("available");
        assert_eq!(available.release_notes.as_deref(), Some("- Faster pairing"));

        write_installed(home.path(), "stable", "0.4.10");
        let current = read_status(home.path(), &host, &release_signing_key()).expect("status");
        assert!(!current.newer_release_available);
        assert_eq!(current.available_release, None);
    }

    #[test]
    fn stable_and_canary_manifests_are_not_interchangeable() {
        let stable_home = TempHome::new();
        write_stack_files(stable_home.path());
        write_installed(stable_home.path(), "stable", "0.4.9");
        let stable_before = snapshot_home(stable_home.path());
        let key = release_signing_key();
        let host = FakeHost {
            manifests: vec![
                (ReleaseChannel::Stable, signed("0.4.9", pinned_services())),
                (ReleaseChannel::Canary, signed("0.4.10", pinned_services())),
            ],
            tags: Vec::new(),
        };

        let stable = read_status(stable_home.path(), &host, &key).expect("stable status");
        assert_eq!(stable.channel, ReleaseChannel::Stable);
        assert_eq!(stable.platform_version, "0.4.9");
        assert!(!stable.newer_release_available);
        assert_eq!(snapshot_home(stable_home.path()), stable_before);

        let canary_home = TempHome::new();
        write_stack_files(canary_home.path());
        write_installed(canary_home.path(), "canary", "0.4.9");
        let canary_before = snapshot_home(canary_home.path());
        let canary_host = FakeHost {
            manifests: vec![
                (ReleaseChannel::Stable, signed("0.4.9", pinned_services())),
                (ReleaseChannel::Canary, signed("0.4.10", pinned_services())),
            ],
            tags: Vec::new(),
        };

        let canary = read_status(canary_home.path(), &canary_host, &key).expect("canary status");
        assert_eq!(canary.channel, ReleaseChannel::Canary);
        assert_eq!(canary.platform_version, "0.4.9");
        assert!(canary.newer_release_available);
        assert_eq!(snapshot_home(canary_home.path()), canary_before);
        let stored = fs::read_to_string(installed_release_path(canary_home.path())).unwrap();
        assert!(stored.contains("canary"), "{stored}");
        assert!(!stored.contains("stable"), "{stored}");
    }

    #[test]
    fn a_bad_signature_is_rejected_before_any_home_change() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "stable", "0.4.9");
        let before = snapshot_home(home.path());
        let signed_bytes = sign_manifest(
            &release_manifest("0.4.10", pinned_services()),
            &other_signing_key(),
        );
        let host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed_bytes)],
            tags: Vec::new(),
        };

        let report = read_status(home.path(), &host, &release_signing_key()).expect("status");

        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert_eq!(report.platform_version, "0.4.9");
        assert!(!report.newer_release_available);
        assert_eq!(snapshot_home(home.path()), before);
        assert!(snapshot_home(home.path()).iter().all(|(path, _)| {
            path != "docker-compose.yml"
                || fs::read(home.path().join(path)).unwrap() == b"services: {}\n"
        }));
    }

    #[test]
    fn a_manifest_that_does_not_pin_every_service_is_rejected() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "stable", "0.4.9");
        let before = snapshot_home(home.path());
        let key = release_signing_key();

        let missing_postgres: Vec<ServiceImage> = pinned_services()
            .into_iter()
            .filter(|service| service.service != "postgres")
            .collect();
        let mut tagged_latest = pinned_services();
        tagged_latest
            .iter_mut()
            .find(|service| service.service == "nemu-core")
            .unwrap()
            .image = "ghcr.io/zed-softworks-official/nemu-core:latest".to_string();
        let mut tagged_canary = pinned_services();
        tagged_canary
            .iter_mut()
            .find(|service| service.service == "nemu-matter")
            .unwrap()
            .digest = "canary".to_string();

        for (label, services) in [
            ("missing postgres", missing_postgres),
            ("core image tag :latest", tagged_latest),
            ("matter digest is not a pin", tagged_canary),
        ] {
            let host = FakeHost {
                manifests: vec![(ReleaseChannel::Stable, signed("0.4.10", services))],
                tags: Vec::new(),
            };
            let report = read_status(home.path(), &host, &key).expect(label);
            assert_eq!(report.platform_version, "0.4.9", "{label}");
            assert!(!report.newer_release_available, "{label}");
            assert_eq!(snapshot_home(home.path()), before, "{label}");
        }
    }

    #[test]
    fn a_moved_canary_or_latest_tag_is_not_a_release() {
        let key = release_signing_key();

        let with_old_manifest = TempHome::new();
        write_stack_files(with_old_manifest.path());
        write_installed(with_old_manifest.path(), "stable", "0.4.10");
        let before_old = snapshot_home(with_old_manifest.path());
        let old_manifest = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.4.10", pinned_services()))],
            tags: moved_tags(),
        };
        let report = read_status(with_old_manifest.path(), &old_manifest, &key).expect("status");
        assert!(!report.newer_release_available);
        assert_eq!(report.platform_version, "0.4.10");
        assert_eq!(snapshot_home(with_old_manifest.path()), before_old);

        let without_manifest = TempHome::new();
        write_stack_files(without_manifest.path());
        write_installed(without_manifest.path(), "canary", "0.4.10");
        let before_missing = snapshot_home(without_manifest.path());
        let tags_only = FakeHost {
            manifests: Vec::new(),
            tags: moved_tags(),
        };
        let report = read_status(without_manifest.path(), &tags_only, &key).expect("status");
        assert_eq!(report.channel, ReleaseChannel::Canary);
        assert!(!report.newer_release_available);
        assert_eq!(snapshot_home(without_manifest.path()), before_missing);
    }

    #[test]
    fn an_older_or_equal_platform_version_is_not_offered() {
        let key = release_signing_key();

        let equal = TempHome::new();
        write_stack_files(equal.path());
        write_installed(equal.path(), "stable", "0.4.10");
        let before_equal = snapshot_home(equal.path());
        let equal_host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.4.10", pinned_services()))],
            tags: Vec::new(),
        };
        let report = read_status(equal.path(), &equal_host, &key).expect("equal");
        assert!(!report.newer_release_available);
        assert_eq!(snapshot_home(equal.path()), before_equal);

        let older = TempHome::new();
        write_stack_files(older.path());
        write_installed(older.path(), "stable", "0.4.10");
        let before_older = snapshot_home(older.path());
        let older_host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.4.9", pinned_services()))],
            tags: Vec::new(),
        };
        let report = read_status(older.path(), &older_host, &key).expect("older");
        assert_eq!(report.platform_version, "0.4.10");
        assert!(!report.newer_release_available);
        assert_eq!(snapshot_home(older.path()), before_older);
    }

    #[test]
    fn a_missing_manifest_is_not_a_release() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "stable", "0.4.9");
        let before = snapshot_home(home.path());
        let key = release_signing_key().verifying_key();

        let report = status(
            home.path(),
            &MissingManifestHost,
            Some(&key),
            UpdaterArch::Amd64,
        )
        .expect("status");

        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert_eq!(report.platform_version, "0.4.9");
        assert!(!report.newer_release_available);
        assert_eq!(snapshot_home(home.path()), before);
    }

    #[test]
    fn a_manifest_without_the_release_key_is_not_available() {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "stable", "0.4.9");
        let before = snapshot_home(home.path());
        let host = FakeHost {
            manifests: vec![(ReleaseChannel::Stable, signed("0.4.10", pinned_services()))],
            tags: Vec::new(),
        };

        let report = status(home.path(), &host, None, UpdaterArch::Amd64).expect("status");

        assert!(!report.newer_release_available);
        assert_eq!(report.platform_version, "0.4.9");
        assert_eq!(snapshot_home(home.path()), before);
    }

    fn offers(installed: &str, published: &ReleaseManifest) -> bool {
        let home = TempHome::new();
        write_stack_files(home.path());
        write_installed(home.path(), "canary", installed);
        let key = release_signing_key();
        let host = FakeHost {
            manifests: vec![(ReleaseChannel::Canary, sign_manifest(published, &key))],
            tags: Vec::new(),
        };
        read_status(home.path(), &host, &key)
            .expect("status")
            .newer_release_available
    }

    #[test]
    fn platform_versions_order_by_semver_precedence() {
        let ascending = [
            "0.1.3",
            "0.1.4-canary.1",
            "0.1.4-canary.9",
            "0.1.4-canary.10",
            "0.1.4",
            "0.1.5-canary.1",
            "0.1.10",
            "0.2.0-canary.1",
            "0.2.0",
        ];
        for (i, installed) in ascending.iter().enumerate() {
            for (j, published) in ascending.iter().enumerate() {
                let manifest = release_manifest(published, pinned_services());
                assert_eq!(
                    offers(installed, &manifest),
                    j > i,
                    "{installed} {published}"
                );
            }
        }
    }

    #[test]
    fn a_malformed_platform_version_is_not_offered() {
        for version in [
            "",
            "0.9",
            "0.9.9.9",
            "1.0.0",
            "00.9.9",
            "0.09.9",
            "0.9.09",
            "+0.9.9",
            "0.+9.9",
            "0.9.-9",
            " 0.9.9",
            "0.9.9 ",
            "v0.9.9",
            "0.9.9-",
            "0.9.9-canary",
            "0.9.9-canary.",
            "0.9.9-canary.0",
            "0.9.9-canary.01",
            "0.9.9-canary.+1",
            "0.9.9-canary.1.1",
            "0.9.9-canary.1-canary.1",
            "0.9.9-Canary.1",
            "0.9.9-beta.1",
            "0.9.9+build",
            "0.9.9-canary.1+build",
            "0.9.99999999999999999999",
        ] {
            let manifest = release_manifest(version, pinned_services());
            assert!(!offers("0.1.3", &manifest), "{version:?}");
        }
    }

    #[test]
    fn a_home_on_a_candidate_is_not_offered_a_hotfix() {
        let mut hotfix = release_manifest("0.1.5", pinned_services());
        hotfix.hotfix = true;
        assert!(!offers("0.1.4-canary.2", &hotfix));
        assert!(offers("0.1.4", &hotfix));
        hotfix.hotfix = false;
        assert!(offers("0.1.4-canary.2", &hotfix));
    }

    #[test]
    fn a_normal_manifest_omits_hotfix_and_a_hotfix_is_signed() {
        let key = release_signing_key();
        let mut manifest = release_manifest("0.1.4", pinned_services());
        manifest.migrations.clear();
        let json = |text: &str| serde_json::to_string(text).unwrap();
        let services: Vec<String> = manifest
            .services
            .iter()
            .map(|service| {
                format!(
                    r#"{{"service":"{}","image":"{}","digest":"{}"}}"#,
                    service.service, service.image, service.digest
                )
            })
            .collect();
        let files: Vec<String> = manifest
            .stack_files
            .iter()
            .map(|file| {
                format!(
                    r#"{{"path":{},"contents":{}}}"#,
                    json(&file.path),
                    json(&file.contents)
                )
            })
            .collect();
        let before = format!(
            r#"{{"platformVersion":"0.1.4","services":[{}],"stackFiles":[{}],"migrations":[],"updater":{{"amd64":"{}","arm64":"{}"}}}}"#,
            services.join(","),
            files.join(","),
            manifest.updater.amd64,
            manifest.updater.arm64
        );
        assert_eq!(
            String::from_utf8(super::manifest_signing_bytes(&manifest)).unwrap(),
            before
        );

        manifest.hotfix = true;
        let signed = String::from_utf8(sign_manifest(&manifest, &key)).unwrap();
        let public = key.verifying_key();
        assert!(
            super::verify_manifest(signed.as_bytes(), &public)
                .unwrap()
                .hotfix
        );
        assert!(signed.contains(r#","hotfix":true"#));
        let stripped = signed.replace(r#","hotfix":true"#, "");
        assert!(super::verify_manifest(stripped.as_bytes(), &public).is_err());
    }
}
