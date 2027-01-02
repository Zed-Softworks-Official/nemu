use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::*;
use crate::daemon::handle_line;
use crate::fakes::SlotContent;
use crate::install::{InstallError, hourly_check};
use crate::manifest::ManifestHostError;
use crate::os_manifest::OsManifest;
use crate::set_maintenance_flag;
use crate::system_slot::SystemSlot::{A, B};
use crate::test_support::*;

const INTERVAL: u64 = 7200;
const BUNDLE: &[u8] = b"the bundle of OS version 0.4.0";

pub(crate) struct Controller {
    pub(crate) daemon: FakeDaemon,
    pub(crate) os: Arc<FakeOs>,
    pub(crate) world: Arc<World>,
    pub(crate) home: TempHome,
}

impl Controller {
    pub(crate) fn offering(version: &str) -> Self {
        let controller = Self::with_releases(FakeHost {
            manifests: Vec::new(),
        });
        controller.offer(&offer(version));
        controller
    }

    pub(crate) fn with_releases(releases: FakeHost) -> Self {
        let home = TempHome::new();
        seed_home(home.path());
        let world = Arc::new(World::new(home.path()));
        *world.services.lock().unwrap() = running_like_release(3);
        let os = Arc::new(FakeOs::new(home.path(), &world));
        *os.bundle.lock().unwrap() = Ok(BUNDLE.to_vec());
        let mut daemon = FakeDaemon::new(home.path(), Arc::clone(&world), releases);
        daemon.os = Some(Arc::clone(&os));
        let controller = Self {
            daemon,
            os,
            world,
            home,
        };
        controller.boots_into(A, "0.3.0", "running-build");
        controller
    }

    fn boots_into(&self, slot: SystemSlot, version: &str, build: &str) {
        self.os.slots.runs(slot, slot);
        let identity = json!({ "osVersion": version, "board": "pi5", "build": build });
        std::fs::write(&self.os.identity_file, identity.to_string()).unwrap();
    }

    pub(crate) fn offer(&self, manifest: &OsManifest) {
        *self.os.served.lock().unwrap() = Ok(Some(signed_os(manifest, &release_signing_key())));
    }

    pub(crate) fn tick(&self) -> Result<bool, InstallError> {
        self.daemon
            .with_env(|env| hourly_check(self.home.path(), env))
    }

    pub(crate) fn an_hour_later(&self) -> Result<bool, InstallError> {
        self.world.now.fetch_add(INTERVAL, Ordering::SeqCst);
        self.tick()
    }

    pub(crate) fn status(&self) -> Value {
        let answer = handle_line(r#"{"op":"localStatus"}"#, &self.daemon);
        serde_json::to_value(answer).unwrap()["status"]["os"].clone()
    }

    fn step(&self) -> Value {
        self.status()["update"]["step"].clone()
    }

    fn failure(&self) -> String {
        let status = self.status();
        assert_eq!(status.get("update"), None);
        let result = &status["lastUpdateResult"];
        assert_eq!(result["outcome"], "failed");
        assert_eq!(result["osVersion"], "0.4.0");
        assert!(result["startedAt"].is_u64() && result["finishedAt"].is_u64());
        result["error"].as_str().unwrap().to_string()
    }

    fn bundle_file(&self) -> PathBuf {
        self.home.path().join(BUNDLE_FILE)
    }

    pub(crate) fn writes(&self) -> usize {
        self.calls("write ")
    }

    pub(crate) fn calls(&self, call: &str) -> usize {
        let log = self.os.slots.log();
        log.iter().filter(|line| line.starts_with(call)).count()
    }

    fn downloads(&self) -> usize {
        let log = self.world.log.lock().unwrap();
        log.iter()
            .filter(|line| line.starts_with("download "))
            .count()
    }

    fn assert_ready(&self) {
        assert_eq!(self.step(), "readyToRestart", "{}", self.status());
        assert_eq!(
            self.os.slots.content(B),
            Some(SlotContent::Bundle(BUNDLE.to_vec()))
        );
        assert_eq!(self.os.slots.active_and_default(), (A, A));
        assert!(!self.bundle_file().exists());
    }

    fn assert_nothing_written(&self) {
        assert_eq!(self.os.slots.content(B), None);
        assert!(!self.bundle_file().exists());
    }

    fn on_step(&self, watch: impl Fn(&str) + Send + Sync + 'static) {
        let world = Arc::clone(&self.world);
        self.os.slots.on_call(move |call| {
            world.note(&format!("slots {call}"));
            watch(call);
        });
    }
}

pub(crate) fn offer(version: &str) -> OsManifest {
    let mut manifest = os_manifest(version);
    manifest.build = format!("build-of-{version}");
    let bundle = &mut manifest.boards.get_mut("pi5").unwrap().bundle.file;
    *bundle = describe_file(BUNDLE, bundle.url.clone()).unwrap();
    manifest
}

pub(crate) fn newer_release() -> FakeHost {
    host_for(signed_with(
        &release_manifest(pinned_services(9), false),
        &release_signing_key(),
    ))
}

#[test]
fn an_offered_os_release_ends_ready_in_the_spare_slot() {
    let controller = Controller::offering("0.4.0");
    let started_at = 500;
    controller.world.now.store(started_at, Ordering::SeqCst);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (home, steps) = (controller.home.path().to_path_buf(), Arc::clone(&seen));
    *controller.world.observer.lock().unwrap() = Some(Box::new(move || {
        if let Some(update) = record(&home) {
            steps.lock().unwrap().push(json!(update));
        }
    }));

    assert_eq!(controller.tick(), Ok(false));

    let size = BUNDLE.len();
    let at_step = |step: &str, done: usize, total: usize| {
        json!({
            "targetOsVersion": "0.4.0",
            "targetBuild": "build-of-0.4.0",
            "previousOsVersion": "0.3.0",
            "startedAt": started_at,
            "step": step,
            "stepStartedAt": started_at,
            "stepProgress": { "done": done, "total": total },
        })
    };
    assert_eq!(
        *seen.lock().unwrap(),
        [
            at_step("downloading", 0, size),
            at_step("downloading", size / 2, size),
            at_step("writing", 50, 100),
        ]
    );
    let mut ready = at_step("readyToRestart", 0, 0);
    ready["slot"] = "b".into();
    assert_eq!(
        controller.status(),
        json!({
            "osVersion": "0.3.0",
            "board": "pi5",
            "osRelease": { "result": "notChecked" },
            "update": ready,
            "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
            "restartExpectedAt": "1970-01-01T03:00:00Z",
            "supportAccess": false,
        })
    );
    controller.assert_ready();
    let hash = &offer("0.4.0").boards["pi5"].bundle.slot_hash;
    assert_eq!(
        controller.os.slots.log(),
        ["running".to_string(), format!("write {hash}")]
    );
}

#[test]
fn an_os_release_that_is_ready_is_not_prepared_again() {
    let controller = Controller::offering("0.4.0");
    controller.tick().unwrap();
    let ready = controller.status();

    controller.tick().unwrap();
    controller.an_hour_later().unwrap();

    assert_eq!(controller.status(), ready);
    assert_eq!((controller.downloads(), controller.writes()), (1, 1));
}

#[test]
fn the_record_says_ready_only_after_the_slot_is_flushed_to_the_drive() {
    let controller = Controller::offering("0.4.0");

    kill_before_sync(|| controller.tick());

    assert_eq!(controller.writes(), 1);
    assert_eq!(controller.step(), "writing");
}

#[test]
fn a_damaged_download_is_not_written_and_is_tried_again_at_the_next_check() {
    let shorter = BUNDLE[1..].to_vec();
    let longer = [BUNDLE, b"!"].concat();
    let mut changed = BUNDLE.to_vec();
    changed[0] ^= 1;
    for (bundle, reason) in [
        (Ok(changed), "its SHA-256 is not the one in the OS manifest"),
        (Ok(shorter), "it ended after 29 of 30 bytes"),
        (
            Ok(longer),
            "it is larger than the 30 bytes in the OS manifest",
        ),
        (Err("no route to host".to_string()), "no route to host"),
    ] {
        let controller = Controller::offering("0.4.0");
        *controller.os.bundle.lock().unwrap() = bundle;

        assert_eq!(controller.tick(), Ok(false));

        assert_eq!(
            controller.failure(),
            format!("could not download https://example.com/bundle: {reason}")
        );
        controller.assert_nothing_written();

        *controller.os.bundle.lock().unwrap() = Ok(BUNDLE.to_vec());
        controller.tick().unwrap();
        assert_eq!(controller.downloads(), 1, "not before the next check");
        controller.an_hour_later().unwrap();
        controller.assert_ready();
        assert_eq!(controller.status().get("lastUpdateResult"), None);
    }
}

#[test]
fn a_download_stops_as_soon_as_it_is_too_large() {
    let controller = Controller::offering("0.4.0");
    *controller.os.bundle.lock().unwrap() = Ok(vec![0; 10 * BUNDLE.len()]);

    controller.tick().unwrap();

    assert!(controller.failure().contains("larger than"));
    let log = controller.world.log.lock().unwrap();
    assert!(!log.iter().any(|line| line.starts_with("downloaded half")));
}

#[test]
fn without_room_for_the_bundle_nothing_is_downloaded() {
    let controller = Controller::offering("0.4.0");
    let needed = BUNDLE.len() as u64 + GIB;
    controller.world.free.store(needed - 1, Ordering::SeqCst);

    assert_eq!(controller.tick(), Ok(false));

    assert_eq!(
        controller.failure(),
        "not enough free space: 1074 MB needed, 1073 MB free"
    );
    assert_eq!(controller.downloads(), 0);

    controller.world.free.store(needed, Ordering::SeqCst);
    controller.an_hour_later().unwrap();
    controller.assert_ready();
}

#[test]
fn a_failed_write_keeps_the_running_slot_and_removes_the_bundle() {
    let controller = Controller::offering("0.4.0");
    controller.os.slots.fail_next("write");

    assert_eq!(controller.tick(), Ok(false));

    assert!(controller.failure().starts_with("write sha512-256:"));
    assert_eq!(controller.os.slots.active_and_default(), (A, A));
    assert!(!controller.bundle_file().exists());

    controller.an_hour_later().unwrap();
    controller.assert_ready();
}

#[test]
fn an_os_update_cut_off_at_any_moment_starts_over_at_the_next_check() {
    for (phase, step) in [
        ("download ", "downloading"),
        ("downloaded half", "downloading"),
        ("slots write", "writing"),
    ] {
        let controller = Controller::offering("0.4.0");
        controller.world.kill(phase, 1, || controller.tick());
        assert_eq!(controller.step(), step);

        controller.tick().unwrap();

        assert_eq!(controller.status().get("update"), None, "{phase}");
        assert_eq!(controller.status().get("lastUpdateResult"), None);
        assert!(!controller.bundle_file().exists());
        assert_eq!(controller.downloads(), 1);

        controller.an_hour_later().unwrap();

        controller.assert_ready();
        assert_eq!(controller.downloads(), 2);
    }
}

#[test]
fn a_bundle_left_without_a_record_is_removed() {
    let controller = Controller::offering("0.4.0");
    controller.tick().unwrap();
    std::fs::remove_file(controller.home.path().join(RECORD_FILE)).unwrap();
    std::fs::write(controller.bundle_file(), b"half").unwrap();

    controller.tick().unwrap();

    assert!(!controller.bundle_file().exists());
}

#[test]
fn no_other_job_starts_while_an_os_release_is_prepared() {
    let controller = Controller::offering("0.4.0");
    let home = controller.home.path().to_path_buf();
    controller.on_step(move |call| {
        for job in [HostJob::Update, HostJob::Backup, HostJob::Restore] {
            if call.starts_with("write") {
                assert_eq!(
                    HostLock::try_acquire(&home, job).unwrap_err(),
                    HostLockError::Busy(Some(HostJob::OsUpdate))
                );
            }
        }
    });

    controller.tick().unwrap();

    controller.assert_ready();
    HostLock::try_acquire(controller.home.path(), HostJob::Backup).expect("free again");
}

#[test]
fn an_os_update_waits_for_the_next_check_while_another_job_runs() {
    for job in [
        HostJob::Update,
        HostJob::Backup,
        HostJob::Restore,
        HostJob::Restart,
    ] {
        let controller = Controller::offering("0.4.0");
        let running = Arc::new(Mutex::new(None));
        let (home, held) = (controller.home.path().to_path_buf(), Arc::clone(&running));
        *controller.os.on_fetch.lock().unwrap() = Some(Box::new(move || {
            *held.lock().unwrap() = Some(HostLock::acquire(&home, job).unwrap());
        }));

        assert_eq!(controller.tick(), Ok(false));

        assert_eq!(controller.downloads(), 0, "{job:?}");
        assert_eq!(controller.status().get("update"), None);
        assert_eq!(controller.status().get("lastUpdateResult"), None);

        *controller.os.on_fetch.lock().unwrap() = None;
        *running.lock().unwrap() = None;
        controller.an_hour_later().unwrap();
        controller.assert_ready();
    }
}

#[test]
fn an_os_update_does_not_start_in_maintenance_mode() {
    let controller = Controller::offering("0.4.0");
    let home = controller.home.path().to_path_buf();
    *controller.os.on_fetch.lock().unwrap() = Some(Box::new(move || {
        set_maintenance_flag(&home, true).unwrap();
    }));

    controller.tick().unwrap();

    assert_eq!(controller.downloads(), 0);
    assert_eq!(controller.status().get("update"), None);
}

#[test]
fn a_newer_release_installs_first_and_the_os_release_at_the_next_check() {
    let controller = Controller::with_releases(newer_release());
    controller.offer(&offer("0.4.0"));

    assert_eq!(controller.tick(), Ok(true));
    assert_eq!(controller.os.slots.log(), [] as [&str; 0]);
    assert_eq!(controller.status().get("update"), None);

    assert_eq!(controller.an_hour_later(), Ok(false));
    controller.assert_ready();
}

#[test]
fn a_release_that_does_not_install_leaves_the_os_release_for_later() {
    let controller = Controller::with_releases(newer_release());
    controller.offer(&offer("0.4.0"));
    controller.world.pull_failures.store(1, Ordering::SeqCst);

    controller.tick().unwrap_err();

    assert_eq!(controller.os.slots.log(), [] as [&str; 0]);
    assert_eq!(controller.downloads(), 0);
}

#[test]
fn without_the_identity_file_no_os_update_runs() {
    let controller = Controller::offering("0.4.0");
    std::fs::remove_file(&controller.os.identity_file).unwrap();
    std::fs::write(controller.bundle_file(), b"half").unwrap();
    *controller.os.on_fetch.lock().unwrap() =
        Some(Box::new(|| panic!("the OS manifest was fetched")));

    assert_eq!(controller.tick(), Ok(false));

    assert_eq!(controller.os.slots.log(), [] as [&str; 0]);
    let log = controller.world.log.lock().unwrap();
    assert!(!log.iter().any(|line| line.starts_with("download ")));
}

#[test]
fn a_ready_os_release_that_is_no_longer_offered_is_dropped() {
    let withdrawn = OsManifest {
        issued_at: 2,
        withdrawn: vec![offer("0.4.0").os_version],
        ..offer("0.4.0")
    };
    let needs_a_newer_release = OsManifest {
        issued_at: 2,
        min_platform_version: crate::PlatformVersion::parse("0.9.0").unwrap(),
        ..offer("0.4.0")
    };
    for changed in [withdrawn, needs_a_newer_release] {
        let controller = Controller::offering("0.4.0");
        controller.tick().unwrap();
        controller.assert_ready();
        controller.offer(&changed);

        controller.an_hour_later().unwrap();

        assert_eq!(controller.status().get("update"), None);
        assert_eq!(controller.downloads(), 1);
    }
}

#[test]
fn a_newer_os_release_replaces_the_one_that_is_ready() {
    let controller = Controller::offering("0.4.0");
    controller.tick().unwrap();
    controller.offer(&OsManifest {
        issued_at: 2,
        ..offer("0.5.0")
    });

    controller.an_hour_later().unwrap();

    controller.assert_ready();
    assert_eq!(controller.status()["update"]["targetOsVersion"], "0.5.0");
    assert_eq!(controller.writes(), 2);
}

#[test]
fn a_ready_os_release_stays_while_the_channel_cannot_be_read() {
    let forged = signed_os(&offer("0.5.0"), &other_signing_key());
    let offline = ManifestHostError::Unavailable("offline".to_string());
    for answer in [Err(offline), Ok(Some(forged))] {
        let controller = Controller::offering("0.4.0");
        controller.tick().unwrap();
        let ready = controller.status();
        *controller.os.served.lock().unwrap() = answer;

        assert_eq!(controller.an_hour_later(), Ok(false));

        assert_eq!(controller.status(), ready);
    }
}

#[test]
fn a_ready_record_is_dropped_once_its_slot_or_its_build_runs() {
    for (slot, version, build) in [
        (B, "0.3.0", "running-build"),
        (A, "0.4.0", "build-of-0.4.0"),
    ] {
        let controller = Controller::offering("0.4.0");
        controller.tick().unwrap();
        controller.boots_into(slot, version, build);

        controller.tick().unwrap();

        assert_eq!(controller.status().get("update"), None, "{slot:?} {build}");
        assert_eq!(controller.status().get("lastUpdateResult"), None);
    }
}

#[test]
fn a_ready_record_stays_while_the_engine_does_not_answer() {
    let controller = Controller::offering("0.4.0");
    controller.tick().unwrap();
    controller.os.slots.fail_next("running");

    controller.tick().unwrap();

    controller.assert_ready();
}

#[test]
fn a_leftover_waits_until_the_host_is_free() {
    let controller = Controller::offering("0.4.0");
    controller
        .world
        .kill("downloaded half", 1, || controller.tick());
    let backup = HostLock::acquire(controller.home.path(), HostJob::Backup).unwrap();

    controller.tick().unwrap();
    assert_eq!(controller.step(), "downloading");

    drop(backup);
    controller.tick().unwrap();
    assert_eq!(controller.status().get("update"), None);
}

#[test]
fn no_os_update_starts_while_the_running_slot_is_on_trial() {
    let controller = Controller::offering("0.4.0");
    controller.os.slots.runs(B, A);

    assert_eq!(controller.tick(), Ok(false));

    assert_eq!(controller.calls("write"), 0);
    assert_eq!(controller.downloads(), 0);
    assert_eq!(controller.status().get("update"), None);
}

#[test]
fn an_engine_that_cannot_say_which_slot_runs_is_the_result() {
    let controller = Controller::offering("0.4.0");
    controller.os.slots.fail_next("running");

    controller.tick().unwrap();

    assert_eq!(controller.failure(), "running failed");
    controller.assert_nothing_written();
}
