use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, PermissionsExt, chown};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::daemon::handle_line;
use crate::install::{BINARY_DIR, MAINTENANCE_FILE, SNAPSHOT_DIR};
use crate::installed_release_path;
use crate::manifest::ReleaseManifest;
use crate::test_support::*;

const RECORD: &str = "updater/update.json";
const RESULT: &str = "updater/update-result.json";
const INTERVAL: u64 = 7200;

#[derive(Debug, Clone, PartialEq)]
struct Release {
    platform_version: Option<String>,
    generation: String,
    updater: Vec<u8>,
    stack: Vec<String>,
    zigbee: String,
    matter_data_written_by: String,
    containers: Vec<(String, String)>,
}

fn release_on(home: &Path, world: &World) -> Release {
    let text = |path: &str| fs::read_to_string(home.join(path)).unwrap_or_default();
    let generation = generation(home);
    let mut containers: Vec<_> = world
        .services
        .lock()
        .unwrap()
        .iter()
        .map(|running| (running.service.clone(), running.digest.clone()))
        .collect();
    containers.sort();
    Release {
        platform_version: read_stored(home).platform_version,
        updater: fs::read(home.join(BINARY_DIR).join(&generation)).unwrap_or_default(),
        generation,
        stack: [
            "docker-compose.yml",
            "mosquitto/mosquitto.conf",
            "fetch-matter-roots.sh",
        ]
        .map(text)
        .to_vec(),
        zigbee: text("zigbee2mqtt/configuration.yaml"),
        matter_data_written_by: text(MATTER_WRITTEN_BY),
        containers,
    }
}

fn status(home: &Path) -> Value {
    let reader = FakeDaemon::reader(home);
    let response = handle_line(r#"{"op":"localStatus"}"#, &reader);
    serde_json::to_value(response).unwrap()["status"].clone()
}

fn release(platform_version: &str, matter: u8) -> ReleaseManifest {
    let mut manifest = release_manifest(pinned_services(matter), false);
    manifest.platform_version = platform_version.to_string();
    manifest
}

fn published(manifest: &ReleaseManifest) -> FakeHost {
    host_for(signed_with(manifest, &release_signing_key()))
}

struct Home {
    dir: TempHome,
    world: World,
    host: FakeHost,
}

impl Home {
    fn new() -> Self {
        let dir = TempHome::new();
        seed_home(dir.path());
        let world = World::new(dir.path());
        world.clock_step.store(20, Ordering::SeqCst);
        world.horizon.store(1_000_000, Ordering::SeqCst);
        *world.services.lock().unwrap() = running_like_release(3);
        fs::write(dir.path().join(MATTER_WRITTEN_BY), digest(3)).unwrap();
        Self {
            dir,
            world,
            host: published(&release("0.4.10", 9)),
        }
    }

    fn holding_an_older_snapshot() -> Self {
        let mut home = Self::new();
        run_install(home.path(), &home.world, &home.host).expect("first Release");
        home.host = published(&release("0.4.11", 11));
        home
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn release(&self) -> Release {
        release_on(self.path(), &self.world)
    }

    fn check(&self) -> Result<bool, String> {
        run_hourly(self.path(), &self.world, &self.host).map_err(|error| error.to_string())
    }

    fn install(&self) -> Result<(), String> {
        run_install(self.path(), &self.world, &self.host).map_err(|error| error.to_string())
    }

    fn roll_back(&self) -> Result<(), String> {
        run_rollback(self.path(), &self.world, &self.host).map_err(|error| error.to_string())
    }

    fn cut_off_install(&self, phase: &str) {
        self.world.kill(phase, 1, || self.install());
    }

    fn an_interval_later(&self) {
        self.world.now.fetch_add(INTERVAL, Ordering::SeqCst);
    }

    fn not_due(&self) {
        let mut stored = read_stored(self.path());
        stored.last_hourly_check = Some(self.world.now.load(Ordering::SeqCst));
        fs::write(
            installed_release_path(self.path()),
            serde_json::to_vec(&stored).unwrap(),
        )
        .unwrap();
    }

    fn hold_maintenance(&self) {
        fs::write(self.path().join(MAINTENANCE_FILE), b"1\n").unwrap();
    }

    fn assert_out_of_maintenance(&self) {
        let status = status(self.path());
        assert_eq!(status["maintenanceMode"], false, "maintenance mode");
        assert_eq!(status["rollbackStuck"], false, "stuck");
        assert!(!self.path().join(RECORD).exists(), "a record is left");
        assert!(self.world.containers_run(), "containers do not run");
    }
}

#[test]
fn an_install_cut_off_while_it_applies_the_release_is_rolled_back_by_the_first_check() {
    for (phase, step) in [
        ("definitions", "installing"),
        ("recreate mosquitto", "installing"),
        ("recreate nemu-matter", "installing"),
        ("health", "checkingHealth"),
    ] {
        for reboots in [false, true] {
            let home = Home::new();
            let before = home.release();
            home.cut_off_install(phase);
            assert_eq!(status(home.path())["update"]["step"], step);
            if reboots {
                home.world.power_cut();
            }

            assert_eq!(home.check(), Ok(false), "{phase}");

            home.assert_out_of_maintenance();
            assert_eq!(home.release(), before, "{phase}");
            assert_eq!(
                status(home.path())["lastUpdateResult"],
                json!({"outcome": "rolledBack"})
            );
        }
    }
}

#[test]
fn a_release_whose_install_was_cut_off_is_installed_after_the_next_interval() {
    let home = Home::new();
    home.cut_off_install("health");

    assert_eq!(home.check(), Ok(false));
    assert_eq!(home.check(), Ok(false));
    assert_eq!(
        home.release().platform_version.as_deref(),
        Some("0.4.9"),
        "the interval has not passed"
    );

    home.an_interval_later();
    assert_eq!(home.check(), Ok(true));
    assert_eq!(home.release().platform_version.as_deref(), Some("0.4.10"));
    home.assert_out_of_maintenance();
}

#[test]
fn a_release_whose_services_do_not_start_is_tried_again_after_the_next_interval() {
    let home = Home::new();
    let before = home.release();
    home.world.recreate_failures.store(1, Ordering::SeqCst);

    assert!(home.check().unwrap_err().contains("recreate failed"));
    assert_eq!(home.check(), Ok(false));
    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before, "the interval has not passed");

    home.an_interval_later();
    assert_eq!(home.check(), Ok(true));
    assert_eq!(home.release().platform_version.as_deref(), Some("0.4.10"));
}

#[test]
fn a_release_whose_images_a_power_cut_damaged_is_downloaded_again_and_installed() {
    for cuts in [
        &["pull"][..],
        &["downloaded"],
        &["quiesce"],
        &["downloaded", "pull"],
        &["downloaded", "remove-images"],
        &["pull", "downloaded", "downloaded"],
    ] {
        let home = Home::new();
        for phase in cuts {
            home.cut_off_install(phase);
            home.world.power_cut();
        }

        home.check().expect("the check after the last cut");
        home.an_interval_later();
        home.check().expect("the next interval");

        home.assert_out_of_maintenance();
        assert_eq!(
            home.release().platform_version.as_deref(),
            Some("0.4.10"),
            "{cuts:?}"
        );
    }
}

#[test]
fn images_cut_off_before_they_are_flushed_are_downloaded_again() {
    let home = Home::new();
    kill_before_sync(|| home.install());
    home.world.power_cut();

    assert_eq!(home.check(), Ok(true));

    assert_eq!(home.release().platform_version.as_deref(), Some("0.4.10"));
}

#[test]
fn an_unfinished_download_leaves_the_images_a_rollback_needs_unless_space_is_short() {
    const GIB: u64 = 1024 * 1024 * 1024;
    for (free, old_snapshot, kept) in [
        (20 * GIB, 0, true),
        (2 * GIB, 0, false),
        (GIB / 10, 10 * GIB, false),
    ] {
        for cut_off in [false, true] {
            let home = Home::holding_an_older_snapshot();
            if cut_off {
                home.cut_off_install("downloaded");
                home.world.power_cut();
            }
            *home.world.images.lock().unwrap() = [3, 9]
                .map(|n| ("example/nemu-matter".to_string(), digest(n), 1))
                .to_vec();
            home.world.free.store(free, Ordering::SeqCst);
            fs::File::create(home.path().join(SNAPSHOT_DIR).join("postgres/old-data"))
                .and_then(|file| file.set_len(old_snapshot))
                .unwrap();

            if cut_off {
                home.world.kill("downloaded", 2, || home.install());
            } else {
                home.world.pull_failures.store(1, Ordering::SeqCst);
                home.install().expect_err("the download fails");
            }

            let images = home.world.images.lock().unwrap();
            let held = |n| images.iter().any(|(_, held, _)| *held == digest(n));
            assert!(held(9), "the running image");
            assert_eq!(held(3), kept, "{free} bytes free, cut off: {cut_off}");
        }
    }
}

#[test]
fn a_damaged_image_that_could_not_be_removed_is_removed_by_a_later_check() {
    let home = Home::new();
    home.cut_off_install("downloaded");
    home.world.power_cut();
    *home.world.unremovable_images.lock().unwrap() = vec![digest(9)];
    home.install()
        .expect_err("the damaged image is still there");
    home.world.unremovable_images.lock().unwrap().clear();
    home.an_interval_later();

    assert_eq!(home.check(), Ok(true));

    assert_eq!(home.release().platform_version.as_deref(), Some("0.4.10"));
}

#[test]
fn an_image_damaged_during_a_repair_is_not_kept_for_a_rollback() {
    let mut home = Home::holding_an_older_snapshot();
    home.cut_off_install("downloaded");
    home.world.power_cut();
    home.host = published(&release("0.4.12", 3));
    home.cut_off_install("downloaded");
    home.world.power_cut();
    home.host = published(&release("0.4.13", 12));

    home.world.kill("downloaded", 2, || home.install());

    let images = home.world.images.lock().unwrap();
    assert!(!images.iter().any(|(_, held, _)| *held == digest(3)));
}

#[test]
fn a_damaged_image_is_removed_even_when_a_rollback_needs_it() {
    let mut home = Home::holding_an_older_snapshot();
    home.host = published(&release("0.4.11", 3));
    home.cut_off_install("downloaded");
    home.world.power_cut();
    home.host = published(&release("0.4.12", 11));

    home.world.kill("downloaded", 2, || home.install());

    let images = home.world.images.lock().unwrap();
    assert!(!images.iter().any(|(_, held, _)| *held == digest(3)));
}

#[test]
fn an_install_cut_off_before_it_changed_the_home_resumes_it_without_restoring_a_snapshot() {
    let home = Home::holding_an_older_snapshot();
    let before = home.release();
    home.cut_off_install("quiesce");
    fs::remove_dir_all(home.path().join(SNAPSHOT_DIR)).unwrap();
    fs::create_dir_all(home.path().join(SNAPSHOT_DIR).join("postgres")).unwrap();
    home.world.paused.store(true, Ordering::SeqCst);

    assert_eq!(home.check(), Ok(false));

    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
    assert_eq!(status(home.path())["rollbackSnapshotAvailable"], false);
    assert_eq!(
        status(home.path())["lastUpdateResult"],
        json!({"outcome": "rolledBack"})
    );
}

#[test]
fn an_install_cut_off_before_docker_is_up_again_recovers_on_a_later_check() {
    let home = Home::new();
    let before = home.release();
    home.cut_off_install("resume");
    home.world.resume_failures.store(1, Ordering::SeqCst);

    assert!(home.check().unwrap_err().contains("resume failed"));
    assert_eq!(status(home.path())["maintenanceMode"], true);

    assert_eq!(home.check(), Ok(false));
    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
}

#[test]
fn an_install_that_cannot_record_its_progress_never_starts_to_replace_the_data() {
    let home = Home::new();
    let before = home.release();
    home.world.resume_failures.store(1, Ordering::SeqCst);
    let snapshot_done = home.path().join(SNAPSHOT_DIR).join("runtime.json");
    let staged_record = home.path().join(format!("{RECORD}.next"));
    *home.world.observer.lock().unwrap() = Some(Box::new(move || {
        if snapshot_done.is_file() {
            let _ = fs::create_dir(&staged_record);
        }
    }));

    let error = home.install().unwrap_err();

    let phases = home.world.log.lock().unwrap().clone();
    assert!(
        !phases.iter().any(|phase| phase.starts_with("stop")),
        "{phases:?}"
    );
    assert!(error.contains(RECORD), "{error}");
    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
}

#[test]
fn a_rollback_cut_off_while_it_restores_is_finished_by_the_first_check() {
    let home = Home::new();
    let before = home.release();
    home.install().expect("install");
    home.world.kill("", 1, || home.roll_back());
    fs::remove_dir_all(home.path().join("volumes/postgres")).unwrap();
    home.world.paused.store(true, Ordering::SeqCst);

    assert_eq!(home.check(), Ok(false));

    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
    assert!(home.path().join("volumes/postgres/PG_VERSION").is_file());
    assert_eq!(
        status(home.path())["lastUpdateResult"],
        json!({"outcome": "rolledBack", "reason": "ownerRequested"})
    );
}

#[test]
fn an_owner_who_asks_for_a_rollback_of_a_cut_off_install_gets_the_previous_release() {
    let home = Home::new();
    let before = home.release();
    home.cut_off_install("health");

    assert_eq!(home.roll_back(), Ok(()));

    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
}

fn sweep(name: &str, run: impl Fn(&Home) + Sync, settled: impl Fn(&Home, &Release) + Sync) {
    let rehearsal = Home::holding_an_older_snapshot();
    let before = rehearsal.release();
    rehearsal.world.log.lock().unwrap().clear();
    run(&rehearsal);
    let after = rehearsal.release();
    let phases = rehearsal.world.log.lock().unwrap().clone();
    let updated = Home::holding_an_older_snapshot();
    updated.check().expect("install");
    let whole = [before, after.clone(), updated.release()];
    assert!(phases.len() > 10, "{phases:?}");

    let broken: Vec<String> = std::thread::scope(|scope| {
        let cut_off = |nth: usize, reboots: bool| {
            let home = Home::holding_an_older_snapshot();
            home.world.kill("", nth, || run(&home));
            home.world.recreate_failures.store(0, Ordering::SeqCst);
            if reboots {
                home.world.power_cut();
            }
            home.check().expect("recovery");
            home.assert_out_of_maintenance();
            let held = home.release();
            assert!(whole.contains(&held), "a mixed Home: {held:?}");
            settled(&home, &after);
        };
        let runs: Vec<_> = phases
            .iter()
            .enumerate()
            .flat_map(|(index, phase)| [(index, phase, false), (index, phase, true)])
            .map(|(index, phase, reboots)| {
                let run = scope.spawn(move || cut_off(index + 1, reboots));
                (format!("{phase} reboots={reboots}"), run)
            })
            .collect();
        runs.into_iter()
            .filter_map(|(phase, run)| {
                let cause = run.join().err()?;
                let cause = cause.downcast::<String>().map_or_else(
                    |cause| cause.downcast::<&str>().unwrap().to_string(),
                    |cause| *cause,
                );
                Some(format!("{phase}: {cause}"))
            })
            .collect()
    });
    assert!(
        broken.is_empty(),
        "{name} cut off at {} of {} phases left a broken Home:\n{}",
        broken.len(),
        phases.len() * 2,
        broken.join("\n")
    );
}

#[test]
fn an_install_cut_off_at_any_phase_leaves_one_whole_release_and_is_tried_again() {
    sweep(
        "an install",
        |home| {
            let _ = home.check();
        },
        |home, after| {
            home.an_interval_later();
            home.check().expect("next interval");
            assert_eq!(&home.release(), after);
        },
    );
}

#[test]
fn a_failed_install_cut_off_at_any_phase_of_its_rollback_leaves_one_whole_release() {
    sweep(
        "a failed install",
        |home| {
            home.world.recreate_failures.store(1, Ordering::SeqCst);
            let _ = home.check();
        },
        |_, _| {},
    );
}

#[test]
fn an_owners_rollback_cut_off_at_any_phase_is_finished_and_stays_rolled_back() {
    sweep(
        "a rollback",
        |home| {
            let _ = home.roll_back();
        },
        |home, after| {
            assert_eq!(&home.release(), after);
            assert_eq!(
                read_stored(home.path())
                    .declined_platform_version
                    .as_deref(),
                Some("0.4.10")
            );
        },
    );
}

fn installed_with_its_record() -> (Home, Release) {
    let home = Home::new();
    let kept = Arc::new(Mutex::new(Vec::new()));
    let record = home.path().join(RECORD);
    let keep = Arc::clone(&kept);
    *home.world.observer.lock().unwrap() = Some(Box::new(move || {
        if let Ok(bytes) = fs::read(&record) {
            *keep.lock().unwrap() = bytes;
        }
    }));
    home.install().expect("install");
    *home.world.observer.lock().unwrap() = None;
    let installed = home.release();
    fs::write(home.path().join(RECORD), kept.lock().unwrap().as_slice()).unwrap();
    home.hold_maintenance();
    (home, installed)
}

#[test]
fn an_install_cut_off_after_it_committed_stays_installed() {
    for result_was_recorded in [true, false] {
        let (home, installed) = installed_with_its_record();
        if !result_was_recorded {
            fs::remove_file(home.path().join(RESULT)).unwrap();
        }

        assert_eq!(home.check(), Ok(false));

        home.assert_out_of_maintenance();
        assert_eq!(home.release(), installed);
        assert_eq!(
            status(home.path())["lastUpdateResult"],
            json!({"outcome": "installed", "platformVersion": "0.4.10"})
        );
    }
}

#[test]
fn maintenance_held_by_a_backup_restore_is_left_alone() {
    for rolled_back in [false, true] {
        let home = Home::new();
        home.install().expect("install");
        if rolled_back {
            home.roll_back().expect("rollback");
        }
        let before = home.release();
        let result = status(home.path())["lastUpdateResult"].clone();
        home.hold_maintenance();
        home.an_interval_later();

        assert_eq!(home.check(), Ok(false));
        assert_eq!(
            home.roll_back(),
            Err("the home is already in maintenance".to_string())
        );

        assert_eq!(status(home.path())["maintenanceMode"], true);
        assert_eq!(status(home.path())["lastUpdateResult"], result);
        assert_eq!(home.release(), before, "rolled back before: {rolled_back}");
    }
}

#[test]
fn a_record_left_after_maintenance_ended_does_not_make_a_later_backup_restore_a_cut_off_install() {
    let (home, installed) = installed_with_its_record();
    fs::remove_file(home.path().join(RESULT)).unwrap();
    fs::remove_file(home.path().join(MAINTENANCE_FILE)).unwrap();
    home.not_due();

    assert_eq!(home.check(), Ok(false));
    assert!(!home.path().join(RECORD).exists());

    home.hold_maintenance();
    assert_eq!(home.check(), Ok(false));
    assert_eq!(status(home.path())["maintenanceMode"], true);
    assert_eq!(home.release(), installed);
}

#[test]
fn a_rollback_works_while_the_containers_are_still_paused() {
    let home = Home::new();
    let before = home.release();
    home.install().expect("install");
    home.world.paused.store(true, Ordering::SeqCst);

    assert_eq!(home.roll_back(), Ok(()));

    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
}

#[test]
fn an_install_that_cannot_pause_every_container_leaves_none_paused() {
    let home = Home::new();
    home.world.paused.store(true, Ordering::SeqCst);

    assert_eq!(home.install(), Err("already paused".to_string()));

    home.assert_out_of_maintenance();
}

#[test]
fn restoring_the_updater_binary_leaves_the_file_in_use_as_it_was() {
    let home = Home::new();
    home.install().expect("install");
    let binary = home.path().join(BINARY_DIR).join("1");
    fs::write(&binary, b"the running Updater").unwrap();
    let mut in_use = fs::File::open(&binary).unwrap();

    home.roll_back().expect("rollback");

    let mut held = Vec::new();
    in_use.read_to_end(&mut held).unwrap();
    assert_eq!(held, b"the running Updater");
    assert_eq!(fs::read(&binary).unwrap(), PREVIOUS_UPDATER);
}

#[cfg(target_os = "linux")]
#[test]
fn a_failed_install_rolls_back_while_the_updater_binary_runs() {
    use std::os::unix::process::CommandExt;

    let home = Home::new();
    let binary = home.path().join(BINARY_DIR).join("1");
    fs::copy("/bin/sleep", &binary).unwrap();
    let mut running = std::process::Command::new(&binary)
        .arg0("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let before = home.release();
    home.world.recreate_failures.store(1, Ordering::SeqCst);

    let error = home.install().unwrap_err();
    assert!(running.try_wait().unwrap().is_none(), "it still runs");
    running.kill().unwrap();
    running.wait().unwrap();

    assert_eq!(error, "recreate failed");
    home.assert_out_of_maintenance();
    assert_eq!(home.release(), before);
}

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().mode() & 0o7777
}

fn set_mode(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

#[test]
fn a_rollback_brings_back_the_modes_of_directories_and_files() {
    let home = Home::new();
    let postgres = home.path().join("volumes/postgres");
    let key = home.path().join("identity/keypair");
    let read_only = postgres.join("archive");
    fs::create_dir(&read_only).unwrap();
    fs::write(read_only.join("segment"), b"wal").unwrap();
    set_mode(&read_only, 0o555);
    set_mode(&postgres, 0o700);
    set_mode(&key, 0o600);
    home.install().expect("install");
    set_mode(&read_only, 0o755);
    set_mode(&postgres, 0o755);
    set_mode(&key, 0o644);

    home.roll_back().expect("rollback");

    let restored = [&read_only, &postgres, &key].map(|path| mode(path));
    let segment = fs::read(read_only.join("segment")).unwrap();
    set_mode(&read_only, 0o755);
    let _ = fs::set_permissions(
        home.path().join(SNAPSHOT_DIR).join("postgres/archive"),
        fs::Permissions::from_mode(0o755),
    );
    assert_eq!(restored, [0o555, 0o700, 0o600]);
    assert_eq!(segment, b"wal");
}

fn another_owner(path: &Path) -> Option<(u32, u32)> {
    let current = fs::metadata(path).unwrap();
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if unsafe { libc::geteuid() } == 0 {
        return Some((1000, 1000));
    }
    let mut groups = [0; 256];
    // SAFETY: `groups` has room for the 256 entries the call may write.
    let count = unsafe { libc::getgroups(groups.len() as libc::c_int, groups.as_mut_ptr()) };
    groups[..usize::try_from(count).ok()?]
        .iter()
        .find(|group| **group != current.gid())
        .map(|group| (current.uid(), *group))
}

#[test]
fn a_rollback_brings_back_the_owners_of_directories_and_files() {
    let home = Home::new();
    let paths = [
        "volumes/postgres",
        "volumes/postgres/PG_VERSION",
        "mosquitto/mosquitto.conf",
    ]
    .map(|path| home.path().join(path));
    let Some((uid, gid)) = another_owner(&paths[0]) else {
        return;
    };
    for path in &paths {
        chown(path, Some(uid), Some(gid)).unwrap();
    }
    home.install().expect("install");
    home.roll_back().expect("rollback");

    for path in &paths {
        let owner = fs::metadata(path).unwrap();
        assert_eq!((owner.uid(), owner.gid()), (uid, gid), "{}", path.display());
    }
}

#[test]
fn a_release_keeps_the_owner_and_mode_of_the_files_it_replaces() {
    let home = Home::new();
    let zigbee = home.path().join("zigbee2mqtt/configuration.yaml");
    set_mode(&zigbee, 0o640);
    let owner = another_owner(&zigbee);
    if let Some((uid, gid)) = owner {
        chown(&zigbee, Some(uid), Some(gid)).unwrap();
    }

    home.install().expect("install");

    let replaced = fs::metadata(&zigbee).unwrap();
    assert_eq!(mode(&zigbee), 0o640);
    if let Some(owner) = owner {
        assert_eq!((replaced.uid(), replaced.gid()), owner);
    }
}

#[test]
fn a_snapshot_that_cannot_be_taken_names_the_file_and_the_cause() {
    let home = Home::new();
    let pipe = home.path().join("volumes/postgres/stray-pipe");
    let name = std::ffi::CString::new(pipe.to_str().unwrap()).unwrap();
    // SAFETY: `name` is a NUL-terminated C string that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);

    let error = home.install().unwrap_err();

    assert!(error.contains(pipe.to_str().unwrap()), "{error}");
    assert!(error.contains("os error"), "{error}");
}

#[test]
fn a_release_file_that_cannot_be_written_is_named() {
    let home = Home::new();
    let conf = home.path().join("mosquitto/mosquitto.conf");
    fs::remove_file(&conf).unwrap();
    fs::create_dir(&conf).unwrap();

    let error = home.install().unwrap_err();

    assert!(error.contains(conf.to_str().unwrap()), "{error}");
}

#[test]
fn a_rollback_that_cannot_read_its_snapshot_names_the_file() {
    let home = Home::new();
    home.install().expect("install");
    let runtime = home.path().join(SNAPSHOT_DIR).join("runtime.json");
    fs::remove_file(&runtime).unwrap();

    let error = home.roll_back().unwrap_err();

    assert!(error.contains(runtime.to_str().unwrap()), "{error}");
    assert!(error.contains("os error"), "{error}");
    let next = home.check().unwrap_err();
    assert!(next.contains("rollback failed"), "{next}");
    assert!(next.contains(runtime.to_str().unwrap()), "{next}");
}
