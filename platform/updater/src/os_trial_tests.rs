use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::*;
use crate::HostBinary;
use crate::daemon::{HostOps, UpdaterOps, handle_line};
use crate::host_lock::HostLockError;
use crate::install::HealthView;
use crate::lan_status::lan_status;
use crate::os_manifest::OsManifest;
use crate::os_update::OsUpdateResult;
use crate::os_update::tests::{Controller, newer_release, offer};
use crate::set_maintenance_flag;
use crate::system_slot::SystemSlot::{A, B};
use crate::test_support::*;
use crate::update_window::restart_when_due;

const OLD: &str = "a";
const NEW: &str = "b";
const STARTS_AT_SECS: u64 = 350;
const OTHER_JOBS: [HostJob; 4] = [
    HostJob::Update,
    HostJob::Backup,
    HostJob::Restore,
    HostJob::Restart,
];

const HOLDERS: [(HostJob, &str, &str); 4] = [
    (HostJob::Update, "an Update is running", "updateRunning"),
    (HostJob::Backup, "a Home backup is running", "backupRunning"),
    (
        HostJob::Restore,
        "a Home restore is running",
        "restoreRunning",
    ),
    (
        HostJob::Restart,
        "a service is being restarted",
        "restartRunning",
    ),
];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Cut {
    Power,
    PowerAndSelection,
    Updater,
}

type OnStart = Box<dyn Fn(SystemSlot, &World)>;

struct Home {
    controller: Controller,
    on_start: OnStart,
    confirmed_at: Arc<Mutex<Vec<u64>>>,
    prepared_at: u64,
}

impl Home {
    fn ready() -> Self {
        Self::whose_new_slot(|_| {})
    }

    fn with_nothing_downloaded() -> Self {
        Self::of(Controller::offering("0.4.0"), |_| {})
    }

    fn whose_new_slot(breaks: impl Fn(&World) + 'static) -> Self {
        let controller = Controller::offering("0.4.0");
        controller.tick().unwrap();
        Self::of(controller, breaks)
    }

    fn of(controller: Controller, breaks: impl Fn(&World) + 'static) -> Self {
        let prepared_at = os_update::record(controller.home.path()).map(|update| update.started_at);
        let now = controller.world.now.fetch_add(60, Ordering::SeqCst) + 60;
        let prepared_at = prepared_at.unwrap_or(now);
        let confirmed_at = Arc::new(Mutex::new(Vec::new()));
        let (os, world) = (Arc::downgrade(&controller.os), controller.world.clone());
        let confirms = Arc::clone(&confirmed_at);
        controller.os.slots.on_call(move |call| {
            world.note(&format!("slots {call}"));
            if let ("confirm", Some(os)) = (call, os.upgrade()) {
                let uptime = os.uptime_secs.load(Ordering::SeqCst);
                confirms.lock().unwrap().push(uptime);
            }
        });
        Self {
            controller,
            on_start: Box::new(move |slot, world| {
                world.docker_down.store(false, Ordering::SeqCst);
                *world.during.lock().unwrap() = vec![(0, healthy())];
                world.host_binaries_down.lock().unwrap().clear();
                if slot == B {
                    breaks(world);
                }
            }),
            confirmed_at,
            prepared_at,
        }
    }

    fn with_zigbee_broken_on_the_new_slot() -> Self {
        Self::whose_new_slot(|world| core_reports(world, |view| view.zigbee_online = false))
    }

    fn world(&self) -> &World {
        &self.controller.world
    }

    fn dir(&self) -> &Path {
        self.controller.home.path()
    }

    fn ask(&self) -> Value {
        let answer = handle_line(r#"{"op":"installOsRelease"}"#, &self.controller.daemon);
        serde_json::to_value(answer).unwrap()
    }

    fn restarts_in_the_window(&self) -> bool {
        let (daemon, world) = (&self.controller.daemon, self.world());
        world.now.store(3 * 60 * 60, Ordering::SeqCst);
        lived(|| daemon.with_env(|env| restart_when_due(self.dir(), env, world))).is_none()
    }

    fn accept_now(&self) -> Result<InstallNow, OsInstallRefusal> {
        let daemon = &self.controller.daemon;
        daemon.with_env(|env| accept_now(self.dir(), env))
    }

    fn install_remembered(&self) -> Option<Result<(), String>> {
        let daemon = &self.controller.daemon;
        lived(|| daemon.with_env(|env| install_remembered(self.dir(), env)))
    }

    fn goes_down_when_asked(&self) {
        assert_eq!(lived(|| self.ask()), None, "the Controller did not restart");
    }

    fn controller_starts(&self) {
        let os = &self.controller.os;
        let slot = os.slots.start_up();
        os.boots.fetch_add(1, Ordering::SeqCst);
        os.uptime_secs.store(STARTS_AT_SECS, Ordering::SeqCst);
        self.world().power_cut();
        let (version, build) = match slot {
            A => ("0.3.0", "running-build"),
            B => ("0.4.0", "build-of-0.4.0"),
        };
        let identity = json!({ "osVersion": version, "board": "pi5", "build": build });
        std::fs::write(&os.identity_file, identity.to_string()).unwrap();
        (self.on_start)(slot, self.world());
    }

    fn resume(&self) -> Option<Result<(), String>> {
        lived(|| {
            self.controller
                .daemon
                .with_env(|env| resume(self.dir(), env))
        })
    }

    fn updater_starts(&self) -> bool {
        let os = &self.controller.os;
        lived(|| {
            let _ = self
                .controller
                .daemon
                .with_env(|env| resume(self.dir(), env));
            for _ in 0..20 {
                let _ = self.controller.tick();
                if !os_update::trial_start_underway(self.dir()) {
                    return;
                }
                crate::boot::Boot::sleep(os.as_ref(), Duration::from_secs(60));
            }
            panic!("the OS update never ends");
        })
        .is_some()
    }

    fn settles(&self) {
        for _ in 0..6 {
            if self.updater_starts() {
                return;
            }
            self.controller_starts();
        }
        panic!("the Controller keeps restarting");
    }

    fn installs(&self) {
        self.goes_down_when_asked();
        self.controller_starts();
        self.settles();
    }

    fn installs_with(&self, cut: Cut, moment: usize) -> Option<u64> {
        die_after(Some(moment));
        let mut was_cut = None;
        let mut lives = lived(|| self.ask()).is_some();
        for _ in 0..8 {
            if lives {
                break;
            }
            let cut_now = was_cut.is_none() && !is_about_to_die();
            if cut_now {
                was_cut = Some(self.controller.os.uptime_secs.load(Ordering::SeqCst));
            }
            if !(cut_now && cut == Cut::Updater) {
                if cut_now && cut == Cut::PowerAndSelection {
                    self.controller.os.slots.forget_selection();
                }
                self.controller_starts();
            }
            lives = self.updater_starts();
        }
        assert!(lives, "the Controller keeps restarting");
        die_after(None);
        was_cut
    }

    fn record(&self) -> Value {
        self.controller
            .status()
            .get("update")
            .cloned()
            .unwrap_or_default()
    }

    fn result(&self) -> Value {
        assert_eq!(self.record(), Value::Null);
        let mut result = self.controller.status()["lastUpdateResult"].clone();
        let mut time = |name: &str| {
            let taken = result.as_object_mut().unwrap().remove(name);
            taken.and_then(|time| time.as_u64()).expect(name)
        };
        assert_eq!(time("startedAt"), self.prepared_at);
        assert!(time("finishedAt") > self.prepared_at);
        result
    }

    fn assert_runs(&self, slot: &str) {
        let running = if slot == OLD { (A, A) } else { (B, B) };
        assert_eq!(self.controller.os.slots.active_and_default(), running);
        assert!(self.world().containers_run(), "the services do not run");
    }

    fn assert_installed(&self) {
        assert_eq!(
            self.result(),
            json!({ "outcome": "installed", "osVersion": "0.4.0" })
        );
        self.assert_runs(NEW);
        assert_eq!(self.confirmed_at.lock().unwrap().len(), 1);
    }

    fn assert_fell_back(&self, reason: Value) {
        assert_eq!(
            self.result(),
            json!({ "outcome": "fellBack", "osVersion": "0.4.0", "reason": reason })
        );
        self.assert_runs(OLD);
        self.assert_not_written_again();
    }

    fn assert_not_written_again(&self) {
        let writes = self.controller.writes();
        self.controller.an_hour_later().unwrap();
        self.controller.an_hour_later().unwrap();
        assert_eq!(self.controller.writes(), writes);
        assert_eq!(self.record(), Value::Null);
    }

    fn assert_waits_after(&self, interrupted_starts: u64) {
        let record = self.record();
        assert_eq!(record["step"], "readyToRestart");
        let count = record.get("interruptedStarts").and_then(Value::as_u64);
        assert_eq!(count.unwrap_or(0), interrupted_starts);
        self.assert_runs(OLD);
    }
}

fn core_reports(world: &World, change: impl FnOnce(&mut HealthView)) {
    let mut view = healthy();
    change(&mut view);
    *world.during.lock().unwrap() = vec![(0, view)];
}

fn withdrawn() -> OsManifest {
    OsManifest {
        issued_at: 2,
        withdrawn: vec![offer("0.4.0").os_version],
        ..offer("0.4.0")
    }
}

fn unhealthy(service: &str) -> Value {
    json!({ "kind": "unhealthy", "service": service })
}

#[test]
fn a_healthy_trial_start_is_confirmed_once_at_the_end_of_the_gate() {
    let home = Home::ready();

    home.installs();

    home.assert_installed();
    assert_eq!(
        *home.confirmed_at.lock().unwrap(),
        [STARTS_AT_SECS + HEALTH_GATE_SECS]
    );
    home.assert_not_written_again();
}

#[test]
fn the_slot_is_confirmed_only_after_its_writes_are_on_the_drive() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();

    kill_before_sync(|| home.controller.tick());

    assert_eq!(home.record()["step"], "checkingHealth");
    assert_eq!(home.controller.calls("confirm"), 0);
}

#[test]
fn the_record_names_each_step_before_it_is_taken() {
    let home = Home::with_zigbee_broken_on_the_new_slot();
    let seen = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let (steps, dir) = (Arc::clone(&seen), home.dir().to_path_buf());
    let calls = [
        "stop postgres",
        "slots restart into spare",
        "health",
        "slots restart",
    ];
    let world = Arc::clone(&home.controller.world);
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let log = world.log.lock().unwrap();
        let line = log.last().unwrap();
        if !calls.iter().any(|call| line.starts_with(call)) {
            return;
        }
        let mut record = json!(os_update::record(&dir).unwrap());
        let fields = record.as_object_mut().unwrap();
        for field in ["startedAt", "stepStartedAt", "stepProgress"] {
            fields.remove(field);
        }
        let mut steps = steps.lock().unwrap();
        if steps.last().is_none_or(|(_, last)| *last != record) {
            steps.push((line.split(" maintenance").next().unwrap().into(), record));
        }
    }));

    home.installs();

    let at = |step: Value| {
        let mut record = json!({
            "targetOsVersion": "0.4.0",
            "targetBuild": "build-of-0.4.0",
            "previousOsVersion": "0.3.0",
            "slot": "b",
            "healthyBefore": [
                "docker", "core", "postgresql", "mqttBroker", "zigbee", "matter",
                "valkey", "logReader", "archiver", "restarter",
            ],
        });
        let fields = record.as_object_mut().unwrap();
        fields.extend(step.as_object().unwrap().clone());
        record
    };
    let stop = "stop postgres mosquitto zigbee2mqtt nemu-matter nemu-core";
    assert_eq!(
        *seen.lock().unwrap(),
        [
            (stop.into(), at(json!({ "step": "stoppingServices" }))),
            (
                "slots restart into spare".into(),
                at(json!({ "step": "restarting", "bootId": "boot-1" }))
            ),
            ("health".into(), at(json!({ "step": "checkingHealth" }))),
            (
                stop.into(),
                at(json!({ "step": "fallingBack", "reason": unhealthy("zigbee") }))
            ),
        ]
    );
}

#[test]
fn the_first_service_that_is_missing_at_the_deadline_is_the_reason() {
    type Breaks = fn(&World);
    let broken: [(Breaks, &str); 9] = [
        (
            |world| world.docker_down.store(true, Ordering::SeqCst),
            "docker",
        ),
        (
            |world| core_reports(world, |view| view.answered = false),
            "core",
        ),
        (
            |world| core_reports(world, |view| view.postgres_ok = false),
            "postgresql",
        ),
        (
            |world| {
                core_reports(world, |view| {
                    view.mosquitto_ok = false;
                    view.zigbee_online = false;
                })
            },
            "mqttBroker",
        ),
        (
            |world| core_reports(world, |view| view.zigbee_online = false),
            "zigbee",
        ),
        (
            |world| core_reports(world, |view| view.matter_online = false),
            "matter",
        ),
        (
            |world| core_reports(world, |view| view.log_reader_answers = false),
            "logReader",
        ),
        (
            |world| *world.host_binaries_down.lock().unwrap() = vec![HostBinary::Archiver],
            "archiver",
        ),
        (
            |world| *world.host_binaries_down.lock().unwrap() = vec![HostBinary::Restarter],
            "restarter",
        ),
    ];
    for (breaks, service) in broken {
        let home = Home::whose_new_slot(breaks);

        home.installs();

        home.assert_fell_back(unhealthy(service));
        assert_eq!(home.controller.calls("confirm"), 0, "{service}");
    }
}

#[test]
fn a_service_that_recovers_must_stay_healthy_for_the_whole_gate() {
    let flaps = |recovers_at: u64| {
        move |world: &World| {
            let mut down = healthy();
            down.matter_online = false;
            *world.during.lock().unwrap() = vec![
                (0, healthy()),
                (STARTS_AT_SECS + 10, down),
                (recovers_at, healthy()),
            ];
        }
    };
    let in_time = Home::whose_new_slot(flaps(GATE_ENDS_BEFORE_TRIAL_GUARD_SECS - 60));
    in_time.installs();
    in_time.assert_installed();
    assert_eq!(
        *in_time.confirmed_at.lock().unwrap(),
        [GATE_ENDS_BEFORE_TRIAL_GUARD_SECS]
    );

    let too_late = Home::whose_new_slot(flaps(GATE_ENDS_BEFORE_TRIAL_GUARD_SECS - 59));
    too_late.installs();
    too_late.assert_fell_back(unhealthy("matter"));
}

#[test]
fn what_did_not_work_before_is_not_required_and_the_internet_never_is() {
    let home = Home::whose_new_slot(|world| {
        core_reports(world, |view| {
            view.zigbee_online = false;
            view.internet_reachable = false;
            view.convex_reachable = false;
            view.devices_online = false;
        });
        *world.host_binaries_down.lock().unwrap() = vec![HostBinary::Archiver];
    });
    home.world().before.lock().unwrap().zigbee_online = false;
    *home.world().host_binaries_down.lock().unwrap() = vec![HostBinary::Archiver];

    home.installs();

    home.assert_installed();
}

#[test]
fn a_service_that_can_not_start_holds_up_only_the_gate_that_needs_it() {
    let home = Home::ready();
    home.world().before.lock().unwrap().zigbee_online = false;
    *home.world().unstartable.lock().unwrap() = vec!["zigbee2mqtt".into()];
    home.goes_down_when_asked();
    home.controller_starts();
    assert_eq!(home.resume(), Some(Ok(())));

    assert_eq!(home.result()["outcome"], "installed");
    assert_eq!(*home.world().stopped.lock().unwrap(), ["zigbee2mqtt"]);
}

#[test]
fn a_new_slot_that_does_not_start_falls_back_and_is_not_tried_again() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller.os.slots.forget_selection();
    home.controller_starts();

    home.settles();

    home.assert_fell_back(json!({ "kind": "didNotStart" }));
}

#[test]
fn a_trial_start_without_a_verdict_is_tried_once_more() {
    let home = Home::ready();
    for interrupted_starts in [1, 2] {
        home.goes_down_when_asked();
        home.controller_starts();
        home.world().kill("sleep", 5, || home.controller.tick());
        assert_eq!(home.record()["step"], "checkingHealth");
        home.controller_starts();
        home.settles();
        if interrupted_starts == 1 {
            home.assert_waits_after(1);
            home.controller.an_hour_later().unwrap();
            home.assert_waits_after(1);
        }
    }

    home.assert_fell_back(json!({ "kind": "interrupted" }));
    assert_eq!(home.controller.calls("confirm"), 0);
}

#[test]
fn a_trial_start_that_was_cut_off_can_still_be_installed() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    home.world().kill("sleep", 5, || home.controller.tick());
    home.controller_starts();
    home.settles();
    home.assert_waits_after(1);

    home.installs();

    home.assert_installed();
}

#[test]
fn a_trial_start_that_was_cut_off_is_tried_again_in_the_same_window() {
    let home = Home::ready();
    assert!(home.restarts_in_the_window());
    home.controller_starts();
    home.world().kill("sleep", 5, || home.controller.tick());
    home.controller_starts();
    home.settles();
    home.assert_waits_after(1);

    assert!(home.restarts_in_the_window());
}

#[test]
fn the_second_try_requires_what_worked_before_either_try() {
    for (first, second) in [(true, false), (false, true)] {
        let home = Home::with_zigbee_broken_on_the_new_slot();
        home.world().before.lock().unwrap().zigbee_online = first;
        assert!(home.restarts_in_the_window());
        home.controller_starts();
        home.world().kill("sleep", 5, || home.controller.tick());
        assert_eq!(home.record()["step"], "checkingHealth");
        home.controller_starts();
        home.settles();
        home.assert_waits_after(1);
        home.world().before.lock().unwrap().zigbee_online = second;

        assert!(home.restarts_in_the_window());
        home.controller_starts();
        home.settles();

        home.assert_fell_back(unhealthy("zigbee"));
    }
}

#[test]
fn whenever_the_power_or_the_updater_goes_the_home_ends_whole_on_one_slot() {
    std::thread::scope(|threads| {
        for healthy in [true, false] {
            for cut in [Cut::Power, Cut::PowerAndSelection, Cut::Updater] {
                threads.spawn(move || {
                    let ends = if healthy {
                        STARTS_AT_SECS + HEALTH_GATE_SECS
                    } else {
                        GATE_ENDS_BEFORE_TRIAL_GUARD_SECS
                    };
                    let same_every_second = STARTS_AT_SECS + 3..ends - 3;
                    let mut moment = 0;
                    while let Some(uptime) = ends_whole(healthy, cut, moment) {
                        let steady = same_every_second.contains(&uptime);
                        moment += if steady { 7 } else { 1 };
                    }
                    assert!(moment > 100);
                });
            }
        }
    });
}

fn ends_whole(healthy: bool, cut: Cut, moment: usize) -> Option<u64> {
    let case = format!("healthy: {healthy}, {cut:?} at {moment}");
    let home = if healthy {
        Home::ready()
    } else {
        Home::with_zigbee_broken_on_the_new_slot()
    };
    let was_cut = home.installs_with(cut, moment);
    assert!(home.world().containers_run(), "{case}");
    if home.record() != Value::Null {
        assert_eq!(home.record()["step"], "readyToRestart", "{case}");
        home.assert_runs(OLD);
        home.installs();
    }

    let result = home.result();
    let reason = result["reason"]["kind"].as_str();
    match result["outcome"].as_str() {
        Some("installed") => {
            assert!(healthy, "{case}");
            home.assert_runs(NEW);
        }
        Some("fellBack") => {
            let gate = if healthy { "didNotStart" } else { "unhealthy" };
            let expected = [Some(gate), Some("didNotStart")];
            assert!(expected.contains(&reason), "{case}: {result}");
            home.assert_runs(OLD);
            home.assert_not_written_again();
        }
        _ => panic!("{case}: {result}"),
    }
    let confirmed_at = home.confirmed_at.lock().unwrap().clone();
    assert_eq!(confirmed_at.len(), usize::from(reason.is_none()), "{case}");
    for uptime in confirmed_at {
        assert!(uptime >= STARTS_AT_SECS + HEALTH_GATE_SECS, "{case}");
    }

    home.controller_starts();
    home.settles();
    assert_eq!(home.result(), result, "{case}");
    assert!(home.world().containers_run(), "{case}");
    was_cut
}

#[test]
fn an_updater_that_restarts_during_the_gate_checks_on_until_the_same_deadline() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    home.world().kill("sleep", 15, || home.controller.tick());

    home.settles();

    home.assert_installed();
    assert_eq!(
        *home.confirmed_at.lock().unwrap(),
        [STARTS_AT_SECS + 15 + HEALTH_GATE_SECS]
    );

    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    for _ in 0..3 {
        home.world().kill("sleep", 40, || home.controller.tick());
    }
    home.settles();
    home.assert_fell_back(unhealthy("updater"));
}

#[test]
fn an_updater_that_restarts_before_the_controller_does_restarts_it_again() {
    for cut in ["stop postgres", "slots restart into spare", "sleep"] {
        let home = Home::ready();
        home.world().kill(cut, 1, || home.ask());

        home.settles();
        if cut == "stop postgres" {
            home.assert_waits_after(0);
            home.installs();
        }

        home.assert_installed();
    }
}

#[test]
fn the_wall_clock_does_not_move_the_gate() {
    for jump in [-50_000_i64, 50_000] {
        let home = Home::ready();
        home.world().now.store(100_000, Ordering::SeqCst);
        home.goes_down_when_asked();
        home.controller_starts();
        let world = Arc::clone(&home.controller.world);
        *home.world().during_hook.lock().unwrap() = Some(Box::new(move |uptime| {
            if uptime == STARTS_AT_SECS + 30 {
                let now = world.now.load(Ordering::SeqCst);
                let moved = now.checked_add_signed(jump).unwrap();
                world.now.store(moved, Ordering::SeqCst);
            }
        }));

        home.settles();

        home.assert_installed();
        assert_eq!(
            *home.confirmed_at.lock().unwrap(),
            [STARTS_AT_SECS + HEALTH_GATE_SECS]
        );
    }
}

#[test]
fn a_slot_that_can_not_be_confirmed_falls_back() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    home.controller.os.slots.fail_next("confirm");

    home.settles();

    home.assert_fell_back(json!({ "kind": "notConfirmed", "error": "confirm failed" }));
}

#[test]
fn a_confirmation_that_worked_despite_its_error_is_an_install() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    home.controller.os.slots.fail_next("confirm");
    let os = Arc::downgrade(&home.controller.os);
    home.controller.os.slots.on_call(move |call| {
        if let ("confirm", Some(os)) = (call, os.upgrade()) {
            os.slots.runs(B, B);
        }
    });

    home.settles();

    assert_eq!(home.result()["outcome"], "installed");
    home.assert_runs(NEW);
}

#[test]
fn an_engine_that_stops_answering_on_the_new_slot_falls_back() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller_starts();
    for _ in 0..40 {
        home.controller.os.slots.fail_next("running");
    }
    assert!(!home.updater_starts());
    assert!(home.controller.os.slots.is_restarting());
    home.controller.os.slots.stop_failing();
    home.controller_starts();

    home.settles();

    home.assert_fell_back(json!({ "kind": "notConfirmed", "error": "running failed" }));
}

#[test]
fn an_engine_that_does_not_answer_on_the_old_slot_leaves_the_record_for_later() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller.os.slots.forget_selection();
    home.controller_starts();
    for _ in 0..40 {
        home.controller.os.slots.fail_next("running");
    }

    assert_eq!(home.resume(), Some(Err("running failed".into())));
    assert_eq!(home.record()["step"], "restarting");
    assert!(home.world().containers_run());

    home.controller.os.slots.stop_failing();
    home.settles();
    home.assert_fell_back(json!({ "kind": "didNotStart" }));
}

#[test]
fn services_that_docker_can_not_start_yet_are_started_later() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller.os.slots.forget_selection();
    home.controller_starts();
    home.world().docker_down.store(true, Ordering::SeqCst);

    assert_eq!(home.resume(), Some(Err("docker is down".into())));
    assert_eq!(home.record()["step"], "restarting");

    home.world().docker_down.store(false, Ordering::SeqCst);
    home.settles();
    home.assert_fell_back(json!({ "kind": "didNotStart" }));
}

#[test]
fn a_restart_that_fails_starts_the_services_and_says_why() {
    let fails = |error: &str, breaks: fn(&Home)| {
        let home = Home::ready();
        breaks(&home);

        assert_eq!(home.ask(), json!({ "ok": true, "started": true }));

        assert_eq!(
            home.result(),
            json!({ "outcome": "failed", "osVersion": "0.4.0", "error": error })
        );
        home.assert_runs(OLD);
        HostLock::try_acquire(home.dir(), HostJob::Backup).expect("the host is free");
    };
    fails("restart into spare failed", |home| {
        home.controller.os.slots.fail_next("restart into spare");
    });
    fails("the Controller did not restart", |home| {
        home.controller
            .os
            .restart_hangs
            .store(true, Ordering::SeqCst);
    });
    fails("docker is down", |home| {
        let world = Arc::clone(&home.controller.world);
        *home.world().observer.lock().unwrap() = Some(Box::new(move || {
            let last = world.log.lock().unwrap().last().cloned().unwrap();
            let stopping = last.starts_with("stop ");
            world.docker_down.store(stopping, Ordering::SeqCst);
        }));
    });
}

#[test]
fn an_install_that_can_not_begin_keeps_the_release_that_is_ready() {
    type Breaks = fn(&Home);
    let cases: [(Breaks, &str); 3] = [
        (
            |home| home.controller.os.slots.fail_next("running"),
            "running failed",
        ),
        (
            |home| home.controller.os.slots.runs(B, B),
            "the OS release is not in the spare System slot",
        ),
        (
            |home| home.world().docker_down.store(true, Ordering::SeqCst),
            "Docker does not answer",
        ),
    ];
    for (breaks, error) in cases {
        let home = Home::ready();
        breaks(&home);

        home.ask();

        assert_eq!(home.record()["step"], "readyToRestart");
        let result = &home.controller.status()["lastUpdateResult"];
        assert_eq!(result["error"], error);
        assert_eq!(home.controller.calls("restart"), 0);
        assert!(home.world().containers_run());
    }
}

#[test]
fn an_install_is_refused_with_the_reason() {
    let refused = |home: &Home, error: &str, reason: &str| {
        assert_eq!(
            home.ask(),
            json!({ "ok": false, "error": error, "reason": reason })
        );
        assert_eq!(home.controller.calls("restart"), 0);
        assert!(home.world().containers_run());
    };
    let home = Home::ready();
    for (job, error, reason) in HOLDERS {
        let _held = HostLock::acquire(home.dir(), job).unwrap();
        refused(&home, error, reason);
    }
    set_maintenance_flag(home.dir(), true).unwrap();
    refused(&home, "the Home is in Maintenance mode", "inMaintenance");
    std::fs::write(home.dir().join("updater/rollback-stuck"), b"1").unwrap();
    refused(
        &home,
        "a Rollback is not finished yet",
        "rollbackUnfinished",
    );

    let home = Home::ready();
    update::begin_rollback(
        home.dir(),
        None,
        None,
        0,
        update::RollbackReason::OwnerRequested,
    )
    .unwrap();
    refused(
        &home,
        "an Update that was cut off is not finished yet",
        "updateUnfinished",
    );
}

#[test]
fn an_install_asked_for_before_the_download_downloads_writes_and_restarts() {
    let home = Home::with_nothing_downloaded();
    let steps = Arc::new(Mutex::new(Vec::<Value>::new()));
    let (seen, dir) = (Arc::clone(&steps), home.dir().to_path_buf());
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let step = json!(os_update::record(&dir))["step"].clone();
        let mut seen = seen.lock().unwrap();
        if !step.is_null() && seen.last() != Some(&step) {
            seen.push(step);
        }
    }));

    home.installs();

    home.assert_installed();
    assert_eq!(home.controller.writes(), 1);
    assert_eq!(
        steps.lock().unwrap()[..6],
        [
            json!("downloading"),
            json!("writing"),
            json!("readyToRestart"),
            json!("stoppingServices"),
            json!("restarting"),
            json!("checkingHealth"),
        ]
    );
}

#[test]
fn an_install_writes_the_release_on_offer_when_an_older_one_is_ready() {
    let home = Home::ready();
    home.controller.offer(&OsManifest {
        issued_at: 2,
        ..offer("0.5.0")
    });

    home.goes_down_when_asked();

    assert_eq!(home.controller.writes(), 2);
    let record = home.record();
    assert_eq!(record["step"], "restarting");
    assert_eq!(record["targetOsVersion"], "0.5.0");
}

#[test]
fn an_install_of_a_withdrawn_release_is_refused_and_drops_it() {
    let home = Home::ready();
    home.controller.offer(&withdrawn());

    assert_eq!(home.ask()["reason"], "nothingToInstall");

    assert_eq!(home.record(), Value::Null);
    assert_eq!(home.controller.calls("restart"), 0);
}

#[test]
fn a_release_withdrawn_during_its_download_is_not_installed() {
    let home = Home::with_nothing_downloaded();
    let os = Arc::downgrade(&home.controller.os);
    let world = Arc::clone(&home.controller.world);
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let last = world.log.lock().unwrap().last().cloned().unwrap();
        if let (true, Some(os)) = (last.starts_with("downloaded half"), os.upgrade()) {
            let manifest = signed_os(&withdrawn(), &release_signing_key());
            *os.served.lock().unwrap() = Ok(Some(manifest));
        }
    }));

    assert_eq!(lived(|| home.ask()).unwrap()["ok"], true);

    assert_eq!(home.controller.writes(), 1);
    assert_eq!(home.record(), Value::Null);
    assert_eq!(home.controller.calls("restart"), 0);
}

#[test]
fn an_accepted_install_has_no_earlier_result_when_it_is_answered() {
    let earlier_result = |home: &Home| {
        let result = OsUpdateResult {
            os_version: offer("0.3.0").os_version,
            started_at: 1,
            finished_at: 2,
            outcome: OsUpdateOutcome::Installed,
        };
        os_update::write_result(home.dir(), &result).unwrap();
    };
    let result = |home: &Home| home.controller.status().get("lastUpdateResult").cloned();

    for home in [Home::ready(), Home::with_nothing_downloaded()] {
        earlier_result(&home);
        assert!(matches!(home.accept_now(), Ok(InstallNow::Start(_))));
        assert_eq!(result(&home), None);

        earlier_result(&home);
        let _held = HostLock::acquire(home.dir(), HostJob::OsUpdate).unwrap();
        assert!(matches!(home.accept_now(), Ok(InstallNow::WhenFree)));
        assert_eq!(result(&home), None);
    }

    let refused = Home::ready();
    earlier_result(&refused);
    let _held = HostLock::acquire(refused.dir(), HostJob::Backup).unwrap();
    assert!(refused.accept_now().is_err());
    assert_eq!(result(&refused).unwrap()["finishedAt"], 2);
}

#[test]
fn a_blocked_install_downloads_nothing() {
    let home = Home::with_nothing_downloaded();
    let refused = |reason: &str| {
        assert_eq!(home.ask()["reason"], reason);
        assert_eq!(home.record(), Value::Null);
        assert_eq!(home.controller.writes(), 0);
        let log = home.world().log.lock().unwrap();
        assert!(!log.iter().any(|line| line.starts_with("download")));
    };
    for (job, _, reason) in HOLDERS {
        let _held = HostLock::acquire(home.dir(), job).unwrap();
        refused(reason);
    }
    home.world().before.lock().unwrap().commissioning = true;
    refused("commissioning");
    home.world().before.lock().unwrap().commissioning = false;
    set_maintenance_flag(home.dir(), true).unwrap();
    refused("inMaintenance");
    set_maintenance_flag(home.dir(), false).unwrap();
    *home.controller.os.served.lock().unwrap() = Ok(None);
    refused("nothingToInstall");
    *home.controller.os.served.lock().unwrap() =
        Err(crate::ManifestHostError::Unavailable("no route".into()));
    refused("checkFailed");
}

#[test]
fn a_device_being_added_during_the_download_leaves_the_release_waiting() {
    let home = Home::with_nothing_downloaded();
    let world = Arc::clone(&home.controller.world);
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let log = world.log.lock().unwrap();
        if log.iter().any(|line| line.starts_with("downloaded half")) {
            world.before.lock().unwrap().commissioning = true;
        }
    }));

    assert_eq!(home.ask(), json!({ "ok": true, "started": true }));

    assert_eq!(home.record()["step"], "readyToRestart");
    assert_eq!(home.controller.calls("restart"), 0);
    assert_eq!(
        home.controller.status().get("lastUpdateResult"),
        None,
        "it waits for the Update window"
    );
}

#[test]
fn an_install_asked_for_during_the_download_is_remembered() {
    let home = Home::with_nothing_downloaded();
    let ops = Arc::new(HostOps::new(home.dir()));
    let answers = Arc::new(Mutex::new(Vec::new()));
    let (world, asked, seen) = (
        Arc::clone(&home.controller.world),
        Arc::clone(&ops),
        Arc::clone(&answers),
    );
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let last = world.log.lock().unwrap().last().cloned().unwrap();
        if last.starts_with("downloaded half") {
            let answer = asked.start_os_release_install();
            seen.lock().unwrap().push(answer);
        }
    }));

    home.controller.tick().unwrap();

    assert_eq!(*answers.lock().unwrap(), [Ok(())]);
    assert!(ops.installs_os_release_when_free());
    assert_eq!(home.controller.writes(), 1, "it is written once");
    home.controller.daemon.with_env(|env| {
        assert_eq!(lived(|| install_remembered(home.dir(), env)), None);
    });
    home.controller_starts();
    home.settles();
    home.assert_installed();
}

#[test]
fn an_install_asked_for_before_the_download_has_a_record_is_remembered() {
    let home = Home::with_nothing_downloaded();
    let ops = Arc::new(HostOps::new(home.dir()));
    let answers = Arc::new(Mutex::new(Vec::new()));
    let (asked, seen, dir) = (
        Arc::clone(&ops),
        Arc::clone(&answers),
        home.dir().to_path_buf(),
    );
    home.controller.os.slots.on_call(move |call| {
        if call == "running" {
            assert_eq!(os_update::record(&dir), None);
            seen.lock().unwrap().push(asked.start_os_release_install());
        }
    });

    home.controller.tick().unwrap();

    assert_eq!(*answers.lock().unwrap(), [Ok(())]);
    assert!(ops.installs_os_release_when_free());
}

#[test]
fn a_remembered_install_downloads_what_is_not_written_yet() {
    let home = Home::with_nothing_downloaded();

    assert_eq!(home.install_remembered(), None);

    home.controller_starts();
    home.settles();
    home.assert_installed();
}

#[test]
fn a_remembered_install_ends_with_the_download_it_waited_for() {
    let home = Home::with_nothing_downloaded();
    home.controller.os.slots.fail_next("write");
    home.controller.tick().unwrap();
    let result = &home.controller.status()["lastUpdateResult"];
    assert_eq!(result["outcome"], "failed");

    assert_eq!(home.install_remembered(), Some(Ok(())));

    assert_eq!(home.controller.writes(), 1);
    assert_eq!(home.controller.calls("restart"), 0);
}

#[test]
fn no_other_job_gets_the_host_from_the_stop_to_the_verdict() {
    let home = Home::ready();
    fn busy() -> HostLockError {
        HostLockError::Busy(Some(HostJob::OsUpdate))
    }
    fn all_refused(dir: &Path) {
        for job in OTHER_JOBS {
            assert_eq!(HostLock::try_acquire(dir, job).unwrap_err(), busy());
            let waits = HostLock::acquire(dir, job).unwrap_err();
            assert_eq!(waits, busy(), "a job that would wait is refused too");
        }
        assert_eq!(HostLock::look(dir), Err(busy()));
    }
    for job in OTHER_JOBS {
        HostLock::try_acquire(home.dir(), job).expect("free while the release waits");
    }
    let refusals = Arc::new(Mutex::new(0));
    let (count, dir) = (Arc::clone(&refusals), home.dir().to_path_buf());
    let world = Arc::clone(&home.controller.world);
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let last = world.log.lock().unwrap().last().cloned().unwrap();
        if ["stop", "slots restart", "health", "slots confirm"]
            .iter()
            .any(|call| last.starts_with(call))
        {
            all_refused(&dir);
            *count.lock().unwrap() += 1;
        }
    }));

    home.goes_down_when_asked();
    home.controller_starts();

    all_refused(home.dir());
    let ops = HostOps::new(home.dir());
    let os_update_runs = Err("an OS update is running, try again after it".to_string());
    assert_eq!(ops.start_install(None), os_update_runs);
    assert_eq!(ops.start_rollback(), os_update_runs);
    assert_eq!(
        ops.start_os_release_install().map_err(String::from),
        os_update_runs
    );

    home.settles();

    home.assert_installed();
    assert!(*refusals.lock().unwrap() > 60);
    for job in OTHER_JOBS {
        HostLock::try_acquire(home.dir(), job).expect("free after the verdict");
    }
}

#[test]
fn a_record_that_can_not_be_read_does_not_hold_the_host_or_keep_the_services_stopped() {
    let home = Home::ready();
    home.goes_down_when_asked();
    home.controller.os.slots.forget_selection();
    home.controller_starts();
    assert!(!home.world().containers_run());
    let record = home.dir().join("updater/os-update.json");
    std::fs::write(&record, r#"{"step":"somethingNewer"}"#).unwrap();
    HostLock::try_acquire(home.dir(), HostJob::Backup).expect("the host is free");

    home.settles();

    assert!(home.world().containers_run());
    assert!(!record.exists());
    assert_eq!(home.controller.os.slots.active_and_default(), (A, A));
}

#[test]
fn a_release_is_not_installed_while_an_os_update_waits_for_its_verdict() {
    let home = Home::ready();
    let newer = Controller::with_releases(newer_release());
    home.goes_down_when_asked();
    let record = "updater/os-update.json";
    std::fs::copy(home.dir().join(record), newer.home.path().join(record)).unwrap();
    newer.world.docker_down.store(true, Ordering::SeqCst);

    let error = newer.tick().unwrap_err().to_string();

    assert_eq!(error, "OS update: docker is down");
    assert_eq!(newer.world.recreated_services(), [] as [&str; 0]);
}

#[test]
fn the_lan_sees_each_step_without_versions_or_reasons() {
    let home = Home::with_zigbee_broken_on_the_new_slot();
    let lan = |dir: &Path| serde_json::to_value(lan_status(dir)).unwrap();
    assert_eq!(lan(home.dir()).get("osUpdate"), None, "while it is ready");
    let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let (steps, dir) = (Arc::clone(&seen), home.dir().to_path_buf());
    *home.world().observer.lock().unwrap() = Some(Box::new(move || {
        let status = lan(&dir);
        assert_eq!(status["updating"], false);
        let mut steps = steps.lock().unwrap();
        if let Some(update) = status.get("osUpdate") {
            assert_eq!(update.as_object().unwrap().len(), 2, "{update}");
            if steps
                .last()
                .is_none_or(|last| last["step"] != update["step"])
            {
                steps.push(update.clone());
            }
        }
    }));

    home.installs();

    let step = |step: &str, total: u64| json!({ "step": step, "stepProgress": { "done": 0, "total": total } });
    assert_eq!(
        *seen.lock().unwrap(),
        [
            step("stoppingServices", 0),
            step("restarting", 0),
            step("checkingHealth", HEALTH_GATE_SECS),
            step("fallingBack", 0),
        ]
    );
    assert_eq!(lan(home.dir()).get("osUpdate"), None);

    let preparing = Controller::offering("0.4.0");
    for (phase, expected) in [
        ("downloaded half", json!({ "done": 50, "total": 100 })),
        ("slots write", json!({ "done": 50, "total": 100 })),
    ] {
        preparing.world.kill(phase, 1, || preparing.tick());
        let status = lan(preparing.home.path());
        assert_eq!(status["osUpdate"]["stepProgress"], expected, "{phase}");
        preparing.tick().unwrap();
        preparing.world.now.fetch_add(
            crate::install::HOURLY_CHECK_DEFAULT_SECS * 2,
            Ordering::SeqCst,
        );
    }
}
