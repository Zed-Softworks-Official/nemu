use std::fs::File;
use std::path::Path;

use chrono::{DateTime, Utc};
use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};

use crate::build_identity::build_is_declined;
use crate::files::{create_parent, failed};
use crate::host::DirectoryManifestHost;
use crate::install::UpdaterArch;
use crate::manifest::ManifestHost;
use crate::os_manifest::{OsBoardFiles, OsManifest, OsVersion, verify_os_manifest};
use crate::os_update::{self, OsUpdate, OsUpdateResult};
use crate::update_window::{UpdateWindow, next_restart};
use crate::version::PlatformVersion;
use crate::{ReleaseChannel, ReleaseStatus, StatusError, read_stored_release};

pub(crate) const OS_IDENTITY_FILE: &str = "/etc/nemu-os/release.json";
pub(crate) const SUPPORT_ACCESS_FILE: &str = "/run/nemu-os/support-access";

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsIdentity {
    pub os_version: OsVersion,
    pub board: String,
    pub build: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsStatus {
    pub os_version: OsVersion,
    pub board: String,
    pub os_release: OsReleaseCheck,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<OsUpdate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update_result: Option<OsUpdateResult>,
    #[serde(default)]
    pub update_window: UpdateWindow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_expected_at: Option<DateTime<Utc>>,
    pub support_access: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "result",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OsReleaseCheck {
    NotChecked,
    NoneToInstall,
    Available {
        os_version: OsVersion,
        release_notes: Option<String>,
    },
    Failed {
        error: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OsIneligible {
    OtherBoard,
    NotNewer,
    Withdrawn,
    RunningBuild,
    DeclinedBuild,
    PlatformTooOld,
}

pub(crate) fn eligible_os_release<'a>(
    controller_dir: &Path,
    manifest: &'a OsManifest,
    running: &OsIdentity,
    installed: PlatformVersion,
) -> Result<&'a OsBoardFiles, OsIneligible> {
    let files = manifest
        .boards
        .get(&running.board)
        .ok_or(OsIneligible::OtherBoard)?;
    if manifest.os_version <= running.os_version {
        Err(OsIneligible::NotNewer)
    } else if manifest.withdrawn.contains(&manifest.os_version) {
        Err(OsIneligible::Withdrawn)
    } else if manifest.build == running.build {
        Err(OsIneligible::RunningBuild)
    } else if build_is_declined(controller_dir, &manifest.build) {
        Err(OsIneligible::DeclinedBuild)
    } else if installed < manifest.min_platform_version {
        Err(OsIneligible::PlatformTooOld)
    } else {
        Ok(files)
    }
}

#[derive(Debug)]
pub(crate) struct OsOffer {
    pub(crate) os_version: OsVersion,
    pub(crate) build: String,
    pub(crate) release_notes: Option<String>,
    pub(crate) files: OsBoardFiles,
}

pub(crate) struct OsHost<'a> {
    pub(crate) identity_file: &'a Path,
    pub(crate) support_access_file: &'a Path,
    pub(crate) manifests: &'a dyn ManifestHost,
}

pub(crate) fn status(
    controller_dir: &Path,
    releases: &dyn ManifestHost,
    os: &OsHost<'_>,
    release_key: Option<&VerifyingKey>,
    arch: UpdaterArch,
    trusted_now: Option<DateTime<Utc>>,
) -> Result<ReleaseStatus, StatusError> {
    std::thread::scope(|scope| {
        let os = scope.spawn(|| {
            os_status(
                controller_dir,
                os.identity_file,
                os.support_access_file,
                trusted_now,
                |running| {
                    check(controller_dir, running, os.manifests, release_key)
                        .unwrap_or_else(|error| OsReleaseCheck::Failed { error })
                },
            )
        });
        let report = crate::status(controller_dir, releases, release_key, arch);
        let os = os.join().expect("the OS release check does not panic");
        Ok(ReleaseStatus { os, ..report? })
    })
}

pub(crate) fn local_status(
    controller_dir: &Path,
    identity_file: &Path,
    support_access_file: &Path,
    trusted_now: Option<DateTime<Utc>>,
) -> Result<ReleaseStatus, StatusError> {
    Ok(ReleaseStatus {
        os: os_status(
            controller_dir,
            identity_file,
            support_access_file,
            trusted_now,
            |_| OsReleaseCheck::NotChecked,
        ),
        ..crate::local_status(controller_dir)?
    })
}

fn os_status(
    controller_dir: &Path,
    identity_file: &Path,
    support_access_file: &Path,
    trusted_now: Option<DateTime<Utc>>,
    check: impl FnOnce(&OsIdentity) -> OsReleaseCheck,
) -> Option<Box<OsStatus>> {
    let running = match read_identity(identity_file) {
        Ok(running) => running?,
        Err(error) => {
            eprintln!("updater: {error}");
            return None;
        }
    };
    let os_release = check(&running);
    let update = os_update::record(controller_dir);
    let update_window = UpdateWindow::stored(controller_dir);
    let restart_expected_at = trusted_now
        .filter(|_| update.as_ref().is_some_and(OsUpdate::is_ready))
        .and_then(|now| {
            let failed_at = os_update::start_failed_at(controller_dir);
            next_restart(&update_window, now, failed_at)
        });
    Some(Box::new(OsStatus {
        os_version: running.os_version,
        board: running.board,
        os_release,
        update,
        last_update_result: os_update::last_result(controller_dir),
        update_window,
        restart_expected_at,
        support_access: support_access_file.exists(),
    }))
}

pub(crate) fn read_identity(path: &Path) -> Result<Option<OsIdentity>, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(crate::files::failed("read", path)(error)),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| format!("could not read {}: {error}", path.display()))
}

fn check(
    controller_dir: &Path,
    running: &OsIdentity,
    manifests: &dyn ManifestHost,
    release_key: Option<&VerifyingKey>,
) -> Result<OsReleaseCheck, String> {
    let offer = offered_os_release(controller_dir, running, manifests, release_key)?;
    Ok(offer.map_or(OsReleaseCheck::NoneToInstall, |offer| {
        OsReleaseCheck::Available {
            os_version: offer.os_version,
            release_notes: offer.release_notes,
        }
    }))
}

pub(crate) fn offered_os_release(
    controller_dir: &Path,
    running: &OsIdentity,
    manifests: &dyn ManifestHost,
    release_key: Option<&VerifyingKey>,
) -> Result<Option<OsOffer>, String> {
    let release_key = release_key.ok_or("no release key is pinned")?;
    let stored = read_stored_release(controller_dir)
        .map_err(|error| error.to_string())?
        .unwrap_or_default();
    let installed = stored
        .platform_version
        .as_deref()
        .and_then(PlatformVersion::parse)
        .ok_or("the installed Platform version is not known")?;
    let channel = stored.channel.unwrap_or(ReleaseChannel::Stable);
    let Some(manifest) = newest_os_manifest(controller_dir, channel, manifests, release_key)?
    else {
        return Ok(None);
    };
    let files = eligible_os_release(controller_dir, &manifest, running, installed).cloned();
    Ok(files.ok().map(|files| OsOffer {
        os_version: manifest.os_version,
        build: manifest.build,
        release_notes: manifest.release_notes,
        files,
    }))
}

const ACCEPTING_LOCK: &str = "updater/manifests/os/accepting.lock";

fn lock_accepted(controller_dir: &Path) -> Result<File, String> {
    let path = controller_dir.join(ACCEPTING_LOCK);
    create_parent(&path)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(failed("open", &path))?;
    file.lock().map_err(failed("lock", &path))?;
    Ok(file)
}

pub(crate) fn newest_os_manifest(
    controller_dir: &Path,
    channel: ReleaseChannel,
    manifests: &dyn ManifestHost,
    release_key: &VerifyingKey,
) -> Result<Option<OsManifest>, String> {
    let served = manifests.fetch(channel);
    let _accepting = lock_accepted(controller_dir)?;
    let store = DirectoryManifestHost::new(controller_dir).for_os_releases();
    let accepted = store
        .fetch(channel)
        .map_err(|error| error.to_string())?
        .and_then(|bytes| verify_os_manifest(&bytes, release_key, channel).ok());
    let bytes = match served {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(None),
        Err(error) => return accepted.map(Some).ok_or_else(|| error.to_string()),
    };
    let manifest =
        verify_os_manifest(&bytes, release_key, channel).map_err(|error| error.to_string())?;
    match accepted {
        Some(accepted) if manifest.issued_at < accepted.issued_at => {
            return Err("the OS manifest is older than the newest one accepted".to_string());
        }
        Some(accepted) if accepted == manifest => {}
        _ => store.keep(channel, &bytes)?,
    }
    Ok(Some(manifest))
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::sync::mpsc;
    use std::time::Duration;

    use serde_json::{Value, json};

    use super::*;
    use crate::build_identity::decline_build;
    use crate::host::{DirectoryManifestHost, RemoteManifestHost};
    use crate::manifest::ManifestHostError;
    use crate::test_support::*;

    fn running() -> OsIdentity {
        OsIdentity {
            os_version: OsVersion::parse("0.3.0").unwrap(),
            board: "pi5".to_string(),
            build: "running-build".to_string(),
        }
    }

    fn eligibility(manifest: &OsManifest, installed: &str) -> Result<OsBoardFiles, OsIneligible> {
        let home = TempHome::new();
        eligible_os_release(
            home.path(),
            manifest,
            &running(),
            PlatformVersion::parse(installed).unwrap(),
        )
        .cloned()
    }

    #[test]
    fn an_eligible_os_release_names_this_boards_files() {
        let manifest = os_manifest("0.4.0");

        assert_eq!(
            eligibility(&manifest, "0.2.0"),
            Ok(manifest.boards["pi5"].clone())
        );
    }

    #[test]
    fn a_manifest_without_this_board_is_not_eligible() {
        let mut manifest = os_manifest("0.4.0");
        let files = manifest.boards.remove("pi5").unwrap();
        manifest.boards.insert("cm5".to_string(), files);

        assert_eq!(
            eligibility(&manifest, "0.2.0"),
            Err(OsIneligible::OtherBoard)
        );
    }

    #[test]
    fn an_older_or_equal_os_version_is_not_eligible() {
        for version in ["0.2.9", "0.3.0"] {
            assert_eq!(
                eligibility(&os_manifest(version), "0.2.0"),
                Err(OsIneligible::NotNewer),
                "{version}"
            );
        }
        assert!(eligibility(&os_manifest("0.10.0"), "0.2.0").is_ok());
    }

    #[test]
    fn a_withdrawn_os_version_is_not_eligible() {
        let mut manifest = os_manifest("0.4.0");
        manifest.withdrawn = vec![OsVersion::parse("0.3.5").unwrap()];
        assert!(eligibility(&manifest, "0.2.0").is_ok());

        manifest.withdrawn.push(manifest.os_version);

        assert_eq!(
            eligibility(&manifest, "0.2.0"),
            Err(OsIneligible::Withdrawn)
        );
    }

    #[test]
    fn the_running_build_under_a_newer_os_version_is_not_eligible() {
        let mut manifest = os_manifest("0.4.0");
        manifest.build = running().build;

        assert_eq!(
            eligibility(&manifest, "0.2.0"),
            Err(OsIneligible::RunningBuild)
        );
    }

    #[test]
    fn a_declined_build_is_not_eligible_under_any_os_version() {
        let home = TempHome::new();
        let installed = PlatformVersion::parse("0.2.0").unwrap();
        decline_build(home.path(), &os_manifest("0.4.0").build).unwrap();

        for version in ["0.4.0", "0.5.0"] {
            assert_eq!(
                eligible_os_release(home.path(), &os_manifest(version), &running(), installed),
                Err(OsIneligible::DeclinedBuild),
                "{version}"
            );
        }
    }

    #[test]
    fn an_installed_release_below_the_minimum_is_not_eligible() {
        let manifest = os_manifest("0.4.0");
        assert_eq!(manifest.min_platform_version.to_string(), "0.2.0");

        for installed in ["0.1.9", "0.2.0-canary.3"] {
            assert_eq!(
                eligibility(&manifest, installed),
                Err(OsIneligible::PlatformTooOld),
                "{installed}"
            );
        }
        assert!(eligibility(&manifest, "0.2.1-canary.1").is_ok());
    }

    struct NemuOs {
        home: TempHome,
        fetched: Mutex<Vec<ReleaseChannel>>,
        answer: Result<Option<Vec<u8>>, ManifestHostError>,
    }

    impl ManifestHost for NemuOs {
        fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
            self.fetched.lock().unwrap().push(channel);
            self.answer.clone()
        }
    }

    impl NemuOs {
        fn serving(answer: Result<Option<Vec<u8>>, ManifestHostError>) -> Self {
            let home = TempHome::new();
            seed_home(home.path());
            std::fs::write(
                identity_file(&home),
                r#"{"osVersion":"0.3.0","board":"pi5","build":"running-build","extra":1}"#,
            )
            .unwrap();
            Self {
                home,
                fetched: Mutex::new(Vec::new()),
                answer,
            }
        }

        fn status(&self) -> Value {
            status_of(&self.home, self)
        }
    }

    fn identity_file(home: &TempHome) -> PathBuf {
        home.path().join("nemu-os-release.json")
    }

    fn support_access_file(home: &TempHome) -> PathBuf {
        home.path().join("nemu-os-support-access")
    }

    fn status_of(home: &TempHome, manifests: &dyn ManifestHost) -> Value {
        let key = release_signing_key().verifying_key();
        let releases = host_for(signed_with(
            &release_manifest(pinned_services(9), false),
            &release_signing_key(),
        ));
        let report = status(
            home.path(),
            &releases,
            &OsHost {
                identity_file: &identity_file(home),
                support_access_file: &support_access_file(home),
                manifests,
            },
            Some(&key),
            UpdaterArch::Amd64,
            None,
        )
        .unwrap();
        assert!(report.newer_release_available);
        serde_json::to_value(report).unwrap()
    }

    fn signed(version: &str) -> Vec<u8> {
        signed_os(&os_manifest(version), &release_signing_key())
    }

    fn issued(issued_at: u64, version: &str) -> OsManifest {
        OsManifest {
            issued_at,
            ..os_manifest(version)
        }
    }

    fn read(
        home: &TempHome,
        channel: ReleaseChannel,
        served: Result<Option<Vec<u8>>, ManifestHostError>,
    ) -> Result<Option<OsManifest>, String> {
        let host = NemuOs {
            home: TempHome::new(),
            fetched: Mutex::new(Vec::new()),
            answer: served,
        };
        let key = release_signing_key().verifying_key();
        newest_os_manifest(home.path(), channel, &host, &key)
    }

    fn serve(manifest: &OsManifest) -> Result<Option<Vec<u8>>, ManifestHostError> {
        Ok(Some(signed_os(manifest, &release_signing_key())))
    }

    fn offline() -> Result<Option<Vec<u8>>, ManifestHostError> {
        Err(ManifestHostError::Unavailable("offline".to_string()))
    }

    #[test]
    fn an_older_os_manifest_is_refused_and_the_newest_accepted_one_is_kept() {
        let home = TempHome::new();
        let stable = ReleaseChannel::Stable;
        let old = issued(10, "0.5.0");
        let new = OsManifest {
            withdrawn: vec![old.os_version],
            ..issued(20, "0.4.0")
        };
        assert_eq!(read(&home, stable, serve(&old)), Ok(Some(old.clone())));
        assert_eq!(read(&home, stable, serve(&new)), Ok(Some(new.clone())));

        assert_eq!(
            read(&home, stable, serve(&old)),
            Err("the OS manifest is older than the newest one accepted".to_string())
        );

        assert_eq!(read(&home, stable, offline()), Ok(Some(new.clone())));
        assert_eq!(read(&home, stable, serve(&new)), Ok(Some(new.clone())));
        assert_eq!(read(&home, stable, Ok(None)), Ok(None));
        assert!(read(&home, stable, serve(&old)).is_err());
    }

    #[test]
    fn a_manifest_is_compared_with_the_one_another_process_is_storing() {
        let home = TempHome::new();
        let stable = ReleaseChannel::Stable;
        let (old, new) = (issued(10, "0.4.0"), issued(20, "0.5.0"));
        let other_process = lock_accepted(home.path()).unwrap();
        let (answer, answered) = mpsc::channel();

        std::thread::scope(|scope| {
            scope.spawn(|| answer.send(read(&home, stable, serve(&old))).unwrap());
            let early = answered.recv_timeout(Duration::from_millis(300));
            assert_eq!(early, Err(mpsc::RecvTimeoutError::Timeout));
            DirectoryManifestHost::new(home.path())
                .for_os_releases()
                .keep(stable, &serve(&new).unwrap().unwrap())
                .unwrap();
            drop(other_process);
            assert!(answered.recv().unwrap().is_err());
        });

        assert_eq!(read(&home, stable, offline()), Ok(Some(new)));
    }

    #[test]
    fn a_manifest_of_another_channel_is_refused_and_not_kept() {
        let home = TempHome::new();
        let stable = issued(10, "0.4.0");
        let canary = OsManifest {
            channel: ReleaseChannel::Canary,
            ..issued(20, "0.5.0")
        };
        read(&home, ReleaseChannel::Stable, serve(&stable)).unwrap();

        assert_eq!(
            read(&home, ReleaseChannel::Stable, serve(&canary)),
            Err("the OS manifest is for the canary channel".to_string())
        );

        assert_eq!(
            read(&home, ReleaseChannel::Stable, offline()),
            Ok(Some(stable.clone()))
        );
        assert_eq!(
            read(&home, ReleaseChannel::Canary, serve(&canary)),
            Ok(Some(canary))
        );
        assert_eq!(
            read(&home, ReleaseChannel::Stable, serve(&stable)),
            Ok(Some(stable))
        );
    }

    #[test]
    fn a_kept_manifest_that_another_key_signed_sets_no_age() {
        let home = TempHome::new();
        let stable = ReleaseChannel::Stable;
        let kept = signed_os(&issued(20, "0.9.0"), &other_signing_key());
        DirectoryManifestHost::new(home.path())
            .for_os_releases()
            .keep(stable, &kept)
            .unwrap();

        assert!(read(&home, stable, offline()).is_err());
        assert_eq!(
            read(&home, stable, serve(&issued(10, "0.4.0"))),
            Ok(Some(issued(10, "0.4.0")))
        );
    }

    #[test]
    fn on_nemu_os_the_status_names_the_running_os_and_the_os_release_available() {
        let host = NemuOs::serving(Ok(None));
        let manifests = DirectoryManifestHost::new(host.home.path()).for_os_releases();
        let served = host.home.path().join("updater/manifests/os/stable.json");
        crate::files::write(&served, signed("0.4.0")).unwrap();

        assert_eq!(
            status_of(&host.home, &manifests)["os"],
            json!({
                "osVersion": "0.3.0",
                "board": "pi5",
                "osRelease": {
                    "result": "available",
                    "osVersion": "0.4.0",
                    "releaseNotes": "- Kernel fixes",
                },
                "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
                "supportAccess": false,
            })
        );
    }

    #[test]
    fn an_ineligible_or_missing_os_manifest_leaves_none_to_install() {
        for answer in [None, Some(signed("0.3.0"))] {
            assert_eq!(
                NemuOs::serving(Ok(answer)).status()["os"]["osRelease"],
                json!({ "result": "noneToInstall" })
            );
        }
    }

    #[test]
    fn a_failed_check_is_not_reported_as_no_os_release() {
        let unreachable = Err(ManifestHostError::Unavailable("offline".to_string()));
        let forged = signed_os(&os_manifest("0.4.0"), &other_signing_key());

        for answer in [unreachable, Ok(Some(forged))] {
            let status = NemuOs::serving(answer).status();
            assert_eq!(status["os"]["osVersion"], "0.3.0");
            assert_eq!(status["os"]["osRelease"]["result"], "failed");
        }
    }

    #[test]
    fn without_the_identity_file_there_is_no_os_part_and_no_os_manifest_is_fetched() {
        let host = NemuOs::serving(Ok(Some(signed("0.4.0"))));
        assert!(host.status().get("os").is_some());
        assert_eq!(*host.fetched.lock().unwrap(), [ReleaseChannel::Stable]);
        host.fetched.lock().unwrap().clear();

        std::fs::remove_file(identity_file(&host.home)).unwrap();

        assert_eq!(host.status().get("os"), None);
        assert_eq!(*host.fetched.lock().unwrap(), []);
    }

    #[test]
    fn the_local_status_names_the_running_os_without_checking_the_channel() {
        let host = NemuOs::serving(Ok(None));

        let report = local_status(
            host.home.path(),
            &identity_file(&host.home),
            &support_access_file(&host.home),
            None,
        )
        .unwrap();

        assert_eq!(
            serde_json::to_value(report).unwrap()["os"],
            json!({
                "osVersion": "0.3.0",
                "board": "pi5",
                "osRelease": { "result": "notChecked" },
                "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
                "supportAccess": false,
            })
        );
    }

    #[test]
    fn support_access_is_reported_while_its_file_is_there() {
        let host = NemuOs::serving(Ok(None));
        let reported = || {
            let local = local_status(
                host.home.path(),
                &identity_file(&host.home),
                &support_access_file(&host.home),
                None,
            );
            let local = serde_json::to_value(local.unwrap()).unwrap();
            [host.status(), local].map(|status| status["os"]["supportAccess"].clone())
        };
        assert_eq!(reported(), [false, false]);

        std::fs::write(support_access_file(&host.home), "ssh-ed25519 key").unwrap();

        assert_eq!(reported(), [true, true]);
    }

    #[test]
    fn os_manifests_are_fetched_from_their_own_path_and_not_kept_unread() {
        let home = TempHome::new();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            ["200 OK", "503 Service Unavailable", "404 Not Found"].map(|status| {
                let (mut socket, _) = listener.accept().unwrap();
                let mut head = [0u8; 1024];
                let read = socket.read(&mut head).unwrap();
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nContent-Length: 6\r\nConnection: close\r\n\r\nserved"
                )
                .unwrap();
                let head = String::from_utf8_lossy(&head[..read]);
                head.lines().next().unwrap().to_string()
            })
        });
        let releases = DirectoryManifestHost::new(home.path());
        let manifests = RemoteManifestHost::new(home.path(), base_url).for_os_releases();

        let answers = [(); 3].map(|()| manifests.fetch(ReleaseChannel::Canary));

        let [served, outage, missing] = answers;
        assert_eq!(served, Ok(Some(b"served".to_vec())));
        assert!(matches!(outage, Err(ManifestHostError::Unavailable(_))));
        assert_eq!(missing, Ok(None));
        assert_eq!(
            server.join().unwrap(),
            ["GET /releases/os/canary.json HTTP/1.1"; 3]
        );
        assert_eq!(releases.fetch(ReleaseChannel::Canary), Ok(None));
    }
}
