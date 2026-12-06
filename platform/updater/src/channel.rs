use std::path::Path;

use crate::install::InstallEnv;
use crate::{
    ReleaseChannel, ReleaseManifest, maintenance_mode, read_stored_release, release_is_eligible,
    verify_manifest, write_stored_release,
};

/// The channel an Owner asked for, and whether that switch installed a Release.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChannelSwitch {
    pub channel: ReleaseChannel,
    pub installed: bool,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ChannelError {
    #[error("the installed Platform version is not stored")]
    PlatformVersionMissing,
    #[error("the home is already in maintenance")]
    InMaintenance,
    #[error("the release manifest was rejected")]
    Rejected,
    #[error("{0}")]
    Unavailable(String),
    #[error("{0}")]
    Install(#[from] crate::install::InstallError),
}

/// Saves the Home's Release channel. Installs only when that channel's
/// verified Release is eligible, by calling `install`.
///
/// A Release that is not eligible is not installed; the channel is saved. The hourly check
/// already installs a newer manifest on the stored channel, so a Home that
/// is waiting does not need a second installer. A Release does not overwrite
/// the stored channel. A manifest that does not verify is rejected and leaves
/// Home data unchanged.
pub fn switch_channel(
    controller_dir: &Path,
    channel: ReleaseChannel,
    env: &InstallEnv<'_>,
) -> Result<ChannelSwitch, ChannelError> {
    let chosen = save_channel(controller_dir, channel, env)?;
    if chosen.installed {
        crate::install::install(controller_dir, env, None)?;
    }
    Ok(chosen)
}

/// Saves the Home's Release channel and reports whether that channel has a
/// newer verified Release. It does not install it. `installed` is true when
/// the caller should call `install` next; the daemon does that in the
/// background so an Owner request is answered before the stack restarts.
pub fn save_channel(
    controller_dir: &Path,
    channel: ReleaseChannel,
    env: &InstallEnv<'_>,
) -> Result<ChannelSwitch, ChannelError> {
    if maintenance_mode(controller_dir) {
        return Err(ChannelError::InMaintenance);
    }
    let mut stored = read_stored_release(controller_dir)
        .map_err(|error| ChannelError::Unavailable(error.to_string()))?
        .unwrap_or_default();
    if stored
        .platform_version
        .as_deref()
        .is_none_or(|version| version.trim().is_empty())
    {
        return Err(ChannelError::PlatformVersionMissing);
    }
    let manifest = verified_manifest(env, channel)?;
    let newer = manifest
        .as_ref()
        .is_some_and(|manifest| release_is_eligible(controller_dir, &stored, manifest, env.arch));
    stored.channel = Some(channel);
    stored.canary_convex_site_url = manifest
        .as_ref()
        .and_then(|manifest| crate::canary_convex_on(channel, manifest));
    write_stored_release(controller_dir, &stored)
        .map_err(|error| ChannelError::Unavailable(error.to_string()))?;
    Ok(ChannelSwitch {
        channel,
        installed: newer,
    })
}

/// The Canary Convex site URL `channel`'s verified manifest names, without
/// saving the channel or installing anything. Core asks before it switches a
/// Home to Canary. A manifest that does not verify is rejected.
pub fn canary_convex_site_url_of(
    channel: ReleaseChannel,
    env: &InstallEnv<'_>,
) -> Result<Option<String>, ChannelError> {
    Ok(verified_manifest(env, channel)?
        .and_then(|manifest| crate::canary_convex_on(channel, &manifest)))
}

/// The verified manifest `channel` serves. A missing manifest or a missing
/// release key is `None`; a manifest that does not verify is rejected.
fn verified_manifest(
    env: &InstallEnv<'_>,
    channel: ReleaseChannel,
) -> Result<Option<ReleaseManifest>, ChannelError> {
    let Some(release_key) = env.release_key else {
        return Ok(None);
    };
    let Some(bytes) = env
        .manifests
        .fetch(channel)
        .map_err(|error| ChannelError::Unavailable(error.to_string()))?
    else {
        return Ok(None);
    };
    verify_manifest(&bytes, release_key)
        .map(Some)
        .map_err(|_| ChannelError::Rejected)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as BASE64;
    use ed25519_dalek::{SigningKey, VerifyingKey};

    use super::{ChannelError, canary_convex_site_url_of, switch_channel};
    use crate::install::{
        Clock, ContainerRuntime, CoreHealth, FreeSpace, HealthView, InstallEnv, SpaceReport,
        UpdaterArch, install,
    };
    use crate::manifest::{
        ManifestHost, ManifestHostError, ReleaseManifest, ServiceImage, StackFile, UpdaterBinaries,
        sign_manifest,
    };
    use crate::{
        MissingManifestHost, RELEASE_SERVICES, ReleaseChannel, StoredRelease, hourly_check,
        installed_release_path, status,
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
            let path = std::env::temp_dir().join(format!("nemu-updater-channel-{nanos}-{n}"));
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
        manifests: Mutex<Vec<(ReleaseChannel, Vec<u8>)>>,
    }

    impl FakeHost {
        fn new(manifests: Vec<(ReleaseChannel, Vec<u8>)>) -> Self {
            Self {
                manifests: Mutex::new(manifests),
            }
        }

        fn publish(&self, channel: ReleaseChannel, bytes: Vec<u8>) {
            let mut manifests = self.manifests.lock().expect("manifests");
            if let Some((_, stored)) = manifests.iter_mut().find(|(name, _)| *name == channel) {
                *stored = bytes;
            } else {
                manifests.push((channel, bytes));
            }
        }
    }

    impl ManifestHost for FakeHost {
        fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
            Ok(self
                .manifests
                .lock()
                .expect("manifests")
                .iter()
                .find(|(stored, _)| *stored == channel)
                .map(|(_, bytes)| bytes.clone()))
        }
    }

    struct World {
        now: AtomicU64,
    }

    impl World {
        fn new() -> Self {
            Self {
                now: AtomicU64::new(0),
            }
        }
    }

    impl ContainerRuntime for World {
        fn services(&self) -> Result<Vec<crate::install::RunningService>, String> {
            Ok(Vec::new())
        }

        fn quiesce(&self) -> Result<(), String> {
            Ok(())
        }

        fn resume(&self) -> Result<(), String> {
            Ok(())
        }

        fn pull(&self, _reference: &str) -> Result<(), String> {
            Ok(())
        }

        fn recreate(
            &self,
            _service: &str,
            _digest: &str,
            _pull: crate::install::ImagePull,
        ) -> Result<(), String> {
            Ok(())
        }

        fn definition_hashes(&self) -> Result<Vec<(String, String)>, String> {
            Ok(Vec::new())
        }

        fn rerun_matter_trust_roots(&self, _script: &Path) -> Result<(), String> {
            Ok(())
        }

        fn restart_host_binary(&self, _binary: crate::HostBinary) -> Result<(), String> {
            Ok(())
        }

        fn pause(&self, _service: &str) -> Result<(), String> {
            Ok(())
        }

        fn unpause(&self, _service: &str) -> Result<(), String> {
            Ok(())
        }

        fn stop(&self, _services: &[&str]) -> Result<(), String> {
            Ok(())
        }

        fn start(&self, _services: &[&str]) -> Result<(), String> {
            Ok(())
        }
    }

    impl CoreHealth for World {
        fn before_install(&self) -> HealthView {
            core_only()
        }

        fn during_gate(&self, _at_seconds: u64) -> HealthView {
            core_only()
        }
    }

    impl FreeSpace for World {
        fn report(&self) -> Result<SpaceReport, String> {
            let gib = 1024 * 1024 * 1024;
            Ok(SpaceReport {
                filesystem_total_bytes: 100 * gib,
                free_bytes: 80 * gib,
            })
        }
    }

    impl Clock for World {
        fn now(&self) -> u64 {
            self.now.load(Ordering::SeqCst)
        }

        fn wait_until(&self, deadline: u64) -> bool {
            self.now.store(deadline, Ordering::SeqCst);
            true
        }
    }

    fn core_only() -> HealthView {
        HealthView {
            answered: true,
            postgres_ok: true,
            mosquitto_ok: true,
            zigbee_online: false,
            matter_online: false,
            internet_reachable: false,
            convex_reachable: false,
            devices_online: false,
            log_reader_answers: false,
        }
    }

    fn release_signing_key() -> SigningKey {
        SigningKey::from_bytes(&[0x11; 32])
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

    fn release_manifest(version: &str) -> ReleaseManifest {
        ReleaseManifest {
            platform_version: version.to_string(),
            services: pinned_services(),
            stack_files: vec![
                StackFile {
                    path: "docker-compose.yml".to_string(),
                    contents: format!("name: nemu\n# {version}\n"),
                },
                StackFile {
                    path: "mosquitto/mosquitto.conf".to_string(),
                    contents: "listener 1883\nallow_anonymous false\n".to_string(),
                },
            ],
            migrations: Vec::new(),
            updater: UpdaterBinaries {
                amd64: BASE64.encode(b"amd64-next"),
                arm64: BASE64.encode(b"arm64-next"),
            },
            next_pin: None,
            release_notes: None,
            hotfix: false,
        }
    }

    fn signed(version: &str) -> Vec<u8> {
        sign_manifest(&release_manifest(version), &release_signing_key())
    }

    fn write_stored(home: &Path, stored: &StoredRelease) {
        let path = installed_release_path(home);
        fs::create_dir_all(path.parent().expect("parent")).expect("updater dir");
        fs::write(path, serde_json::to_vec_pretty(stored).expect("json")).expect("write");
    }

    fn read_stored(home: &Path) -> StoredRelease {
        serde_json::from_slice(&fs::read(installed_release_path(home)).unwrap()).unwrap()
    }

    fn seed_running(home: &Path) {
        fs::write(home.join("docker-compose.yml"), "services: {}\n").unwrap();
        fs::create_dir_all(home.join("mosquitto")).unwrap();
        fs::write(home.join("mosquitto/mosquitto.conf"), "listener 1883\n").unwrap();
        fs::create_dir_all(home.join("updater/bin")).unwrap();
        fs::write(home.join("updater/wrapper-generation"), "1\n").unwrap();
        fs::write(home.join("updater/bin/1"), b"previous-updater").unwrap();
    }

    fn generation(home: &Path) -> String {
        fs::read_to_string(home.join("updater/wrapper-generation"))
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    fn switched(
        home: &Path,
        world: &World,
        host: &FakeHost,
        channel: ReleaseChannel,
    ) -> Result<super::ChannelSwitch, ChannelError> {
        let key = release_signing_key();
        let public: VerifyingKey = key.verifying_key();
        switch_channel(
            home,
            channel,
            &InstallEnv {
                manifests: host,
                release_key: Some(&public),
                runtime: world,
                health: world,
                space: world,
                clock: world,
                arch: UpdaterArch::Amd64,
            },
        )
    }

    fn stored_version(channel: ReleaseChannel, version: &str) -> StoredRelease {
        StoredRelease {
            channel: Some(channel),
            platform_version: Some(version.to_string()),
            hourly_check_seconds: Some(3600),
            ..StoredRelease::default()
        }
    }

    #[test]
    fn switching_to_a_newer_canary_release_installs_that_release() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.9"),
        );
        let world = World::new();
        let host = FakeHost::new(vec![
            (ReleaseChannel::Stable, signed("0.4.12")),
            (ReleaseChannel::Canary, signed("0.4.10")),
        ]);

        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Canary).expect("switch");

        assert_eq!(outcome.channel, ReleaseChannel::Canary);
        assert!(outcome.installed);
        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Canary));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(stored.hourly_check_seconds, Some(3600));
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read(home.path().join("updater/bin/2")).unwrap(),
            b"amd64-next"
        );
        assert!(home.path().join("updater/rollback-snapshot").is_dir());
        assert!(!home.path().join("updater/maintenance").is_file());
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "name: nemu\n# 0.4.10\n"
        );
    }

    #[test]
    fn switching_back_to_a_newer_stable_release_installs_that_release() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Canary, "0.4.9"),
        );
        let world = World::new();
        let host = FakeHost::new(vec![
            (ReleaseChannel::Stable, signed("0.4.10")),
            (ReleaseChannel::Canary, signed("0.4.12")),
        ]);

        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");

        assert!(outcome.installed);
        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Stable));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "name: nemu\n# 0.4.10\n"
        );
    }

    #[test]
    fn switching_to_an_older_or_equal_channel_saves_it_and_does_not_install() {
        for (label, published) in [("older", "0.4.2"), ("equal", "0.4.10")] {
            let home = TempHome::new();
            seed_running(home.path());
            write_stored(
                home.path(),
                &stored_version(ReleaseChannel::Stable, "0.4.10"),
            );
            let world = World::new();
            let host = FakeHost::new(vec![
                (ReleaseChannel::Stable, signed("0.4.11")),
                (ReleaseChannel::Canary, signed(published)),
            ]);

            let outcome =
                switched(home.path(), &world, &host, ReleaseChannel::Canary).expect(label);

            assert!(!outcome.installed, "{label}");
            let stored = read_stored(home.path());
            assert_eq!(stored.channel, Some(ReleaseChannel::Canary), "{label}");
            assert_eq!(
                stored.platform_version.as_deref(),
                Some("0.4.10"),
                "{label}"
            );
            assert_eq!(stored.hourly_check_seconds, Some(3600), "{label}");
            assert_eq!(generation(home.path()), "1", "{label}");
            assert!(!home.path().join("updater/bin/2").exists(), "{label}");
            assert!(
                !home.path().join("updater/rollback-snapshot").is_dir(),
                "{label}"
            );
            assert!(
                !home.path().join("updater/maintenance").is_file(),
                "{label}"
            );
            assert_eq!(
                fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
                "services: {}\n",
                "{label}"
            );
        }
    }

    #[test]
    fn a_home_waiting_on_an_older_channel_installs_when_that_channel_publishes_newer() {
        let home = TempHome::new();
        seed_running(home.path());
        let mut waiting = stored_version(ReleaseChannel::Stable, "0.4.10");
        waiting.last_hourly_check = Some(0);
        write_stored(home.path(), &waiting);
        let world = World::new();
        world.now.store(10, Ordering::SeqCst);
        let host = FakeHost::new(vec![
            (ReleaseChannel::Stable, signed("0.4.11")),
            (ReleaseChannel::Canary, signed("0.4.2")),
        ]);

        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Canary).expect("switch");
        assert!(!outcome.installed);
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert_eq!(
            read_stored(home.path()).channel,
            Some(ReleaseChannel::Canary)
        );

        let key = release_signing_key();
        let public = key.verifying_key();
        let check = |world: &World, host: &FakeHost| {
            hourly_check(
                home.path(),
                &InstallEnv {
                    manifests: host,
                    release_key: Some(&public),
                    runtime: world,
                    health: world,
                    space: world,
                    clock: world,
                    arch: UpdaterArch::Amd64,
                },
            )
        };

        assert!(!check(&world, &host).unwrap());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert_eq!(generation(home.path()), "1");

        host.publish(ReleaseChannel::Canary, signed("0.4.11"));
        assert!(!check(&world, &host).unwrap());
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );

        world.now.store(3600, Ordering::SeqCst);
        assert!(check(&world, &host).unwrap());
        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Canary));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.11"));
        assert_eq!(stored.hourly_check_seconds, Some(3600));
        assert_eq!(generation(home.path()), "2");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "name: nemu\n# 0.4.11\n"
        );
    }

    #[test]
    fn a_later_release_keeps_the_stored_channel() {
        let home = TempHome::new();
        seed_running(home.path());
        let mut stored = stored_version(ReleaseChannel::Canary, "0.4.9");
        stored.hourly_check_seconds = Some(7200);
        write_stored(home.path(), &stored);
        let world = World::new();
        let host = FakeHost::new(vec![
            (ReleaseChannel::Stable, signed("0.4.12")),
            (ReleaseChannel::Canary, signed("0.4.10")),
        ]);
        let key = release_signing_key();
        let public = key.verifying_key();

        install(
            home.path(),
            &InstallEnv {
                manifests: &host,
                release_key: Some(&public),
                runtime: &world,
                health: &world,
                space: &world,
                clock: &world,
                arch: UpdaterArch::Amd64,
            },
            None,
        )
        .expect("later release");

        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Canary));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(stored.hourly_check_seconds, Some(7200));
        assert_eq!(generation(home.path()), "2");
    }

    #[test]
    fn a_new_home_stays_on_stable_until_an_owner_switches() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &StoredRelease {
                platform_version: Some("0.4.10".to_string()),
                ..StoredRelease::default()
            },
        );

        let report =
            status(home.path(), &MissingManifestHost, None, UpdaterArch::Amd64).expect("status");
        assert_eq!(report.channel, ReleaseChannel::Stable);
        assert_eq!(report.platform_version, "0.4.10");
        assert_eq!(
            read_stored(home.path()).channel,
            Some(ReleaseChannel::Stable)
        );
        assert_eq!(generation(home.path()), "1");

        let world = World::new();
        let host = FakeHost::new(vec![(ReleaseChannel::Canary, signed("0.4.2"))]);
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Canary).expect("switch");

        assert!(!outcome.installed);
        assert_eq!(outcome.channel, ReleaseChannel::Canary);
        let stored = read_stored(home.path());
        assert_eq!(stored.channel, Some(ReleaseChannel::Canary));
        assert_eq!(stored.platform_version.as_deref(), Some("0.4.10"));
        assert_eq!(generation(home.path()), "1");
    }

    #[test]
    fn a_channel_switch_during_maintenance_does_not_change_the_channel() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.10"),
        );
        fs::write(home.path().join("updater/maintenance"), b"1\n").unwrap();
        let world = World::new();
        let host = FakeHost::new(vec![(ReleaseChannel::Canary, signed("0.4.11"))]);

        let error =
            switched(home.path(), &world, &host, ReleaseChannel::Canary).expect_err("maintenance");

        assert_eq!(error, ChannelError::InMaintenance);
        assert_eq!(
            read_stored(home.path()).channel,
            Some(ReleaseChannel::Stable)
        );
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert_eq!(generation(home.path()), "1");
    }

    #[test]
    fn a_bad_signature_does_not_change_the_channel() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.10"),
        );
        let world = World::new();
        let signed_bytes = sign_manifest(
            &release_manifest("0.4.11"),
            &SigningKey::from_bytes(&[0x22; 32]),
        );
        let host = FakeHost::new(vec![(ReleaseChannel::Canary, signed_bytes)]);

        let error = switched(home.path(), &world, &host, ReleaseChannel::Canary)
            .expect_err("bad signature");

        assert_eq!(error, ChannelError::Rejected);
        assert_eq!(
            read_stored(home.path()).channel,
            Some(ReleaseChannel::Stable)
        );
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.10")
        );
        assert_eq!(generation(home.path()), "1");
        assert_eq!(
            fs::read_to_string(home.path().join("docker-compose.yml")).unwrap(),
            "services: {}\n"
        );
    }

    #[test]
    fn a_home_on_a_candidate_switches_to_stable_without_a_downgrade_or_a_hotfix() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Canary, "0.4.10-canary.2"),
        );
        let world = World::new();
        let mut hotfix = release_manifest("0.4.10");
        hotfix.hotfix = true;
        let host = FakeHost::new(vec![(
            ReleaseChannel::Stable,
            sign_manifest(&hotfix, &release_signing_key()),
        )]);

        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");
        assert!(!outcome.installed);
        host.publish(ReleaseChannel::Stable, signed("0.4.9"));
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");
        assert!(!outcome.installed);
        assert_eq!(generation(home.path()), "1");

        host.publish(ReleaseChannel::Stable, signed("0.4.11"));
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");
        assert!(outcome.installed);
        assert_eq!(
            read_stored(home.path()).platform_version.as_deref(),
            Some("0.4.11")
        );
    }

    #[test]
    fn switching_channel_skips_a_declined_build_under_its_promoted_version() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Canary, "0.4.9"),
        );
        let world = World::new();
        let mut release = release_manifest("0.4.10-canary.1");
        let key = release_signing_key();
        let host = FakeHost::new(vec![(
            ReleaseChannel::Canary,
            sign_manifest(&release, &key),
        )]);
        let public = key.verifying_key();
        let env = InstallEnv {
            manifests: &host,
            release_key: Some(&public),
            runtime: &world,
            health: &world,
            space: &world,
            clock: &world,
            arch: UpdaterArch::Amd64,
        };
        install(home.path(), &env, None).expect("candidate");
        crate::rollback::rollback(home.path(), &env).expect("rollback");

        release.platform_version = "0.4.10".to_string();
        host.publish(ReleaseChannel::Stable, sign_manifest(&release, &key));
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");
        assert!(!outcome.installed);

        host.publish(ReleaseChannel::Stable, signed("0.4.11"));
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");
        assert!(outcome.installed);
    }

    const CANARY_CONVEX: &str = "https://canary-convex.example.site";

    fn naming_canary_convex(mut manifest: ReleaseManifest, url: &str) -> ReleaseManifest {
        manifest.stack_files.push(StackFile {
            path: "channel/canary-convex-site-url".to_string(),
            contents: url.to_string(),
        });
        manifest
    }

    fn signed_naming(version: &str, url: &str) -> Vec<u8> {
        sign_manifest(
            &naming_canary_convex(release_manifest(version), url),
            &release_signing_key(),
        )
    }

    fn reported_url(home: &Path) -> Option<String> {
        crate::local_status(home)
            .expect("local status")
            .canary_convex_site_url
    }

    fn env<'a>(host: &'a FakeHost, world: &'a World, public: &'a VerifyingKey) -> InstallEnv<'a> {
        InstallEnv {
            manifests: host,
            release_key: Some(public),
            runtime: world,
            health: world,
            space: world,
            clock: world,
            arch: UpdaterArch::Amd64,
        }
    }

    #[test]
    fn switching_to_canary_reports_its_convex_and_switching_back_clears_it() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.9"),
        );
        let world = World::new();
        let host = FakeHost::new(vec![
            (
                ReleaseChannel::Stable,
                signed_naming("0.4.9", CANARY_CONVEX),
            ),
            (
                ReleaseChannel::Canary,
                signed_naming("0.4.9", CANARY_CONVEX),
            ),
        ]);
        assert_eq!(reported_url(home.path()), None);

        switched(home.path(), &world, &host, ReleaseChannel::Canary).expect("to canary");
        assert_eq!(reported_url(home.path()).as_deref(), Some(CANARY_CONVEX));

        switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("to stable");
        assert_eq!(reported_url(home.path()), None);
    }

    #[test]
    fn a_canary_manifest_with_a_bad_signature_changes_nothing() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.9"),
        );
        let world = World::new();
        let host = FakeHost::new(vec![(
            ReleaseChannel::Canary,
            signed_naming("0.4.9", CANARY_CONVEX),
        )]);
        switched(home.path(), &world, &host, ReleaseChannel::Canary).expect("to canary");
        let before = read_stored(home.path());

        let forged = sign_manifest(
            &naming_canary_convex(release_manifest("0.4.9"), "https://forged.example.site"),
            &SigningKey::from_bytes(&[0x22; 32]),
        );
        host.publish(ReleaseChannel::Canary, forged);
        let refused = switched(home.path(), &world, &host, ReleaseChannel::Canary);

        assert_eq!(refused, Err(ChannelError::Rejected));
        assert_eq!(read_stored(home.path()), before);
        assert_eq!(reported_url(home.path()).as_deref(), Some(CANARY_CONVEX));
        let public = release_signing_key().verifying_key();
        assert_eq!(
            canary_convex_site_url_of(ReleaseChannel::Canary, &env(&host, &world, &public)),
            Err(ChannelError::Rejected)
        );
    }

    #[test]
    fn the_hourly_check_remembers_the_canary_convex_the_channel_names_now() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Canary, "0.4.9"),
        );
        let world = World::new();
        let host = FakeHost::new(vec![(
            ReleaseChannel::Canary,
            signed_naming("0.4.9", CANARY_CONVEX),
        )]);
        let public = release_signing_key().verifying_key();

        assert!(!hourly_check(home.path(), &env(&host, &world, &public)).expect("check"));

        assert_eq!(reported_url(home.path()).as_deref(), Some(CANARY_CONVEX));
        assert_eq!(generation(home.path()), "1");
    }

    #[test]
    fn a_channels_canary_convex_is_read_without_switching_or_installing() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Stable, "0.4.9"),
        );
        let before = read_stored(home.path());
        let world = World::new();
        let host = FakeHost::new(vec![
            (ReleaseChannel::Stable, signed("0.4.9")),
            (
                ReleaseChannel::Canary,
                signed_naming("0.4.10", CANARY_CONVEX),
            ),
        ]);
        let public = release_signing_key().verifying_key();
        let env = env(&host, &world, &public);

        assert_eq!(
            canary_convex_site_url_of(ReleaseChannel::Canary, &env),
            Ok(Some(CANARY_CONVEX.to_string()))
        );
        assert_eq!(
            canary_convex_site_url_of(ReleaseChannel::Stable, &env),
            Ok(None)
        );
        assert_eq!(read_stored(home.path()), before);
        assert_eq!(generation(home.path()), "1");
    }

    #[test]
    fn a_promoted_build_that_was_declined_on_canary_stays_declined_without_the_canary_convex() {
        let home = TempHome::new();
        seed_running(home.path());
        write_stored(
            home.path(),
            &stored_version(ReleaseChannel::Canary, "0.4.9"),
        );
        let world = World::new();
        let key = release_signing_key();
        let candidate = release_manifest("0.4.10-canary.1");
        let host = FakeHost::new(vec![(
            ReleaseChannel::Canary,
            sign_manifest(
                &naming_canary_convex(candidate.clone(), CANARY_CONVEX),
                &key,
            ),
        )]);
        let public = key.verifying_key();
        let env = env(&host, &world, &public);
        install(home.path(), &env, None).expect("candidate");
        crate::rollback::rollback(home.path(), &env).expect("rollback");

        let promoted = ReleaseManifest {
            platform_version: "0.4.10".to_string(),
            ..candidate
        };
        host.publish(ReleaseChannel::Stable, sign_manifest(&promoted, &key));
        let outcome = switched(home.path(), &world, &host, ReleaseChannel::Stable).expect("switch");

        assert!(!outcome.installed);
    }
}
