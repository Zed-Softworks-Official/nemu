use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

use super::*;
use crate::ReleaseChannel;
use crate::channel::save_channel;
use crate::daemon::handle_line;
use crate::host_lock::HostJob;
use crate::os_manifest::OsManifest;
use crate::os_update::tests::{Controller, offer};
use crate::test_support::*;

const BERLIN: &str = "Europe/Berlin";
const SPRING_FORWARD: &str = "2026-03-29";
const FALL_BACK: &str = "2026-10-25";

fn utc(at: &str) -> DateTime<Utc> {
    at.parse().unwrap()
}

fn window(start: &str, end: &str, timezone: &str) -> UpdateWindow {
    UpdateWindow::parse(start, end, timezone).unwrap()
}

fn quiet<'a>(now: &str, window: &'a UpdateWindow) -> Circumstances<'a> {
    Circumstances {
        trusted_now: Some(utc(now)),
        window,
        failed_at: None,
        host: Ok(()),
        commissioning: false,
    }
}

fn decide(now: &str, window: &UpdateWindow) -> Result<(), WaitReason> {
    may_restart(quiet(now, window))
}

fn opening(opens: &str, closes: &str) -> Option<Opening> {
    Some(Opening {
        opens: utc(opens),
        closes: utc(closes),
    })
}

fn night(window: &UpdateWindow, date: &str) -> Option<Opening> {
    window.opening_on(date.parse().unwrap())
}

#[test]
fn a_restart_is_allowed_only_inside_the_window_with_enough_of_it_left() {
    let window = UpdateWindow::default();

    for (now, allowed) in [
        ("2026-07-01T02:59:59Z", Err(WaitReason::WindowClosed)),
        ("2026-07-01T03:00:00Z", Ok(())),
        ("2026-07-01T04:30:00Z", Ok(())),
        ("2026-07-01T04:30:01Z", Err(WaitReason::TooLittleLeft)),
        ("2026-07-01T04:59:59Z", Err(WaitReason::TooLittleLeft)),
        ("2026-07-01T05:00:00Z", Err(WaitReason::WindowClosed)),
        ("2026-07-01T12:00:00Z", Err(WaitReason::WindowClosed)),
    ] {
        assert_eq!(decide(now, &window), allowed, "{now}");
    }
}

#[test]
fn a_window_can_cross_midnight_in_the_homes_timezone() {
    let window = window("23:00", "01:00", BERLIN);

    for (now, allowed) in [
        ("2026-07-01T20:59:59Z", Err(WaitReason::WindowClosed)),
        ("2026-07-01T21:00:00Z", Ok(())),
        ("2026-07-01T22:15:00Z", Ok(())),
        ("2026-07-01T22:45:00Z", Err(WaitReason::TooLittleLeft)),
        ("2026-07-01T23:00:00Z", Err(WaitReason::WindowClosed)),
    ] {
        assert_eq!(decide(now, &window), allowed, "{now}");
    }
}

#[test]
fn a_clock_that_is_not_trusted_never_restarts_the_controller() {
    let window = UpdateWindow::default();
    let circumstances = Circumstances {
        trusted_now: None,
        ..quiet("2026-07-01T03:00:00Z", &window)
    };

    assert_eq!(may_restart(circumstances), Err(WaitReason::ClockNotTrusted));
}

#[test]
fn a_host_job_or_a_device_being_added_holds_the_restart_back() {
    let window = UpdateWindow::default();
    for job in [
        Some(HostJob::Update),
        Some(HostJob::OsUpdate),
        Some(HostJob::Backup),
        Some(HostJob::Restore),
        Some(HostJob::Restart),
        None,
    ] {
        let circumstances = Circumstances {
            host: Err(HostLockError::Busy(job)),
            ..quiet("2026-07-01T03:00:00Z", &window)
        };
        assert_eq!(
            may_restart(circumstances),
            Err(WaitReason::Host(HostLockError::Busy(job)))
        );
    }
    let circumstances = Circumstances {
        commissioning: true,
        ..quiet("2026-07-01T03:00:00Z", &window)
    };
    assert_eq!(may_restart(circumstances), Err(WaitReason::Commissioning));
}

#[test]
fn a_failed_start_blocks_the_window_it_failed_in_and_no_other() {
    let window = UpdateWindow::default();
    let now = "2026-07-01T04:00:00Z";
    for (failed_at, allowed) in [
        ("2026-06-30T03:30:00Z", Ok(())),
        ("2026-07-01T02:59:59Z", Ok(())),
        ("2026-07-01T03:00:00Z", Err(WaitReason::FailedInThisWindow)),
        ("2026-07-01T04:59:59Z", Err(WaitReason::FailedInThisWindow)),
        ("2026-07-02T03:30:00Z", Ok(())),
    ] {
        let circumstances = Circumstances {
            failed_at: Some(utc(failed_at)),
            ..quiet(now, &window)
        };
        assert_eq!(may_restart(circumstances), allowed, "{failed_at}");
    }
}

#[test]
fn a_window_the_clocks_skip_does_not_open_that_night() {
    let skipped = window("02:00", "03:00", BERLIN);

    assert_eq!(
        night(&skipped, SPRING_FORWARD),
        opening("2026-03-29T01:00:00Z", "2026-03-29T01:00:00Z")
    );
    assert_eq!(
        next_restart(&skipped, utc("2026-03-28T12:00:00Z"), None),
        Some(utc("2026-03-30T00:00:00Z"))
    );
}

#[test]
fn a_time_the_clocks_skip_stands_for_the_moment_they_jump() {
    assert_eq!(
        night(&window("02:30", "04:00", BERLIN), SPRING_FORWARD),
        opening("2026-03-29T01:00:00Z", "2026-03-29T02:00:00Z")
    );
    assert_eq!(
        night(&window("01:00", "02:30", BERLIN), SPRING_FORWARD),
        opening("2026-03-29T00:00:00Z", "2026-03-29T01:00:00Z")
    );
}

#[test]
fn a_time_that_comes_twice_stands_for_its_first() {
    assert_eq!(
        night(&window("02:00", "03:00", BERLIN), FALL_BACK),
        opening("2026-10-25T00:00:00Z", "2026-10-25T02:00:00Z")
    );
    let ends_in_it = window("01:00", "02:30", BERLIN);
    assert_eq!(
        night(&ends_in_it, FALL_BACK),
        opening("2026-10-24T23:00:00Z", "2026-10-25T00:30:00Z")
    );
    assert_eq!(
        decide("2026-10-25T01:10:00Z", &ends_in_it),
        Err(WaitReason::WindowClosed)
    );
}

#[test]
fn a_start_that_failed_in_the_repeated_hour_is_not_repeated_with_it() {
    let window = window("02:00", "03:00", BERLIN);
    let circumstances = Circumstances {
        failed_at: Some(utc("2026-10-25T00:15:00Z")),
        ..quiet("2026-10-25T01:15:00Z", &window)
    };

    assert_eq!(
        may_restart(circumstances),
        Err(WaitReason::FailedInThisWindow)
    );
}

#[test]
fn openings_never_overlap_and_the_next_restart_agrees_with_the_decision() {
    let years = [
        ("Europe/Berlin", "2026-01-01T00:00:00Z"),
        ("America/New_York", "2026-01-01T00:00:00Z"),
        ("America/Santiago", "2026-01-01T00:00:00Z"),
        ("Australia/Lord_Howe", "2026-01-01T00:00:00Z"),
        ("Pacific/Apia", "2011-06-01T00:00:00Z"),
    ];
    let windows = [
        ("03:00", "05:00"),
        ("02:00", "03:00"),
        ("00:00", "01:00"),
        ("23:30", "00:30"),
        ("03:00", "02:59"),
    ];
    for (timezone, from) in years {
        for (start, end) in windows {
            let window = window(start, end, timezone);
            for quarter in 0..(365 * 24 * 4) {
                let now = utc(from) + TimeDelta::minutes(15 * quarter);
                let allowed = decide(&now.to_rfc3339(), &window).is_ok();
                let next = next_restart(&window, now, None).unwrap();
                assert_eq!(next == now, allowed, "{timezone} {start} {now}");
                if quarter % 96 == 0 {
                    let openings: Vec<_> = window.openings(now).collect();
                    assert!(openings.is_sorted_by(|a, b| a.closes <= b.opens));
                }
            }
        }
    }
}

#[test]
fn a_window_is_parsed_or_refused_with_the_reason() {
    for (start, end) in [
        ("03:00", "04:00"),
        ("23:30", "00:30"),
        ("03:00", "02:59"),
        ("00:00", "23:59"),
    ] {
        let written = json!({ "start": start, "end": end, "timezone": BERLIN });
        assert_eq!(json!(window(start, end, BERLIN)), written);
    }
    for time in ["24:00", "3:00", "03:60", "03:00:00", "+3:00", "", "noon"] {
        let error = UpdateWindowError::UnreadableTime;
        assert_eq!(UpdateWindow::parse(time, "12:00", "UTC"), Err(error));
        assert_eq!(UpdateWindow::parse("12:00", time, "UTC"), Err(error));
    }
    for (start, end) in [("03:00", "03:00"), ("03:00", "03:59"), ("23:30", "00:29")] {
        assert_eq!(
            UpdateWindow::parse(start, end, "UTC"),
            Err(UpdateWindowError::TooShort)
        );
    }
    assert_eq!(
        UpdateWindow::parse("03:00", "05:00", "Europe/Atlantis"),
        Err(UpdateWindowError::UnknownTimezone)
    );
}

#[test]
fn a_window_file_that_is_missing_or_unreadable_gives_the_default() {
    let home = TempHome::new();
    assert_eq!(
        UpdateWindow::stored(home.path()),
        window("03:00", "05:00", "UTC")
    );
    for written in [
        "not json",
        r#"{"start":"03:00","end":"03:10","timezone":"UTC"}"#,
    ] {
        crate::files::write(&home.path().join(WINDOW_FILE), written).unwrap();
        assert_eq!(UpdateWindow::stored(home.path()), UpdateWindow::default());
    }
}

fn ready_at(now: &str) -> Controller {
    let controller = Controller::offering("0.4.0");
    clock_reads(&controller, now);
    controller.tick().unwrap();
    assert_eq!(
        controller.status()["update"]["step"],
        "readyToRestart",
        "{}",
        controller.status()
    );
    controller
}

fn clock_reads(controller: &Controller, now: &str) {
    let seconds = utc(now).timestamp().try_into().unwrap();
    controller.world.now.store(seconds, Ordering::SeqCst);
}

fn restarts_with(controller: &Controller, clock_sync: &dyn ClockSyncSource) -> bool {
    lived(|| {
        controller
            .daemon
            .with_env(|env| restart_when_due(controller.home.path(), env, clock_sync))
    })
    .is_none()
}

fn restarts_at(controller: &Controller, now: &str) -> bool {
    clock_reads(controller, now);
    restarts_with(controller, controller.world.as_ref())
}

fn ask(controller: &Controller, request: Value) -> Value {
    json!(handle_line(&request.to_string(), &controller.daemon))
}

#[test]
fn a_release_ready_at_noon_waits_for_the_window_to_open() {
    let controller = ready_at("2026-07-01T12:00:00Z");

    assert_eq!(
        controller.status()["restartExpectedAt"],
        "2026-07-02T03:00:00Z"
    );
    for closed in ["2026-07-01T12:00:00Z", "2026-07-02T02:59:00Z"] {
        assert!(!restarts_at(&controller, closed), "{closed}");
    }
    assert!(restarts_at(&controller, "2026-07-02T03:00:00Z"));
    assert_eq!(controller.calls("restart into spare"), 1);
}

#[test]
fn a_release_ready_inside_the_window_restarts_in_that_window() {
    let controller = ready_at("2026-07-01T03:40:00Z");

    assert_eq!(
        controller.status()["restartExpectedAt"],
        "2026-07-01T03:40:00Z"
    );
    assert!(restarts_at(&controller, "2026-07-01T03:41:00Z"));
}

#[test]
fn a_release_ready_too_late_in_the_window_waits_for_the_next() {
    let controller = ready_at("2026-07-01T04:40:00Z");

    assert_eq!(
        controller.status()["restartExpectedAt"],
        "2026-07-02T03:00:00Z"
    );
    assert!(!restarts_at(&controller, "2026-07-01T04:41:00Z"));
}

#[test]
fn a_backup_holds_the_restart_back_until_later_in_the_same_window() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    let backup = HostLock::acquire(controller.home.path(), HostJob::Backup).unwrap();
    assert!(!restarts_at(&controller, "2026-07-02T03:30:00Z"));

    drop(backup);

    assert!(restarts_at(&controller, "2026-07-02T03:50:00Z"));
}

#[test]
fn a_device_being_added_holds_back_both_ways_to_install() {
    let controller = ready_at("2026-07-01T03:00:00Z");
    controller.world.before.lock().unwrap().commissioning = true;

    assert!(!restarts_at(&controller, "2026-07-01T03:01:00Z"));
    assert_eq!(
        ask(&controller, json!({ "op": "installOsRelease" })),
        json!({ "ok": false, "error": "a device is being added", "reason": "commissioning" })
    );
    assert_eq!(controller.calls("restart"), 0);

    controller.world.before.lock().unwrap().commissioning = false;
    assert!(restarts_at(&controller, "2026-07-01T03:02:00Z"));
}

#[test]
fn a_silent_core_does_not_hold_the_restart_back() {
    let controller = ready_at("2026-07-01T03:00:00Z");
    *controller.world.before.lock().unwrap() = crate::install::HealthView {
        answered: false,
        postgres_ok: false,
        zigbee_online: false,
        matter_online: false,
        ..healthy()
    };

    assert!(restarts_at(&controller, "2026-07-01T03:01:00Z"));
}

#[test]
fn a_clock_that_is_not_synchronized_gives_no_restart_and_no_expectation() {
    let controller = ready_at("2026-07-01T03:00:00Z");
    for clock_sync in [ClockSync::NotSynchronized, ClockSync::Unknown] {
        *controller.world.clock_sync.lock().unwrap() = clock_sync;

        assert!(!restarts_at(&controller, "2026-07-01T03:01:00Z"));
        assert_eq!(controller.status().get("restartExpectedAt"), None);
    }
}

struct JumpsAfterTheDecision<'a> {
    controller: &'a Controller,
    reads: AtomicU64,
    to: &'static str,
}

impl ClockSyncSource for JumpsAfterTheDecision<'_> {
    fn clock_sync(&self) -> ClockSync {
        if self.reads.fetch_add(1, Ordering::SeqCst) == 1 {
            clock_reads(self.controller, self.to);
        }
        ClockSync::Synchronized
    }
}

#[test]
fn a_clock_that_jumps_between_the_decision_and_the_restart_stops_it() {
    let controller = ready_at("2026-07-01T03:00:00Z");
    let clock_sync = JumpsAfterTheDecision {
        controller: &controller,
        reads: AtomicU64::new(0),
        to: "2026-07-01T14:00:00Z",
    };

    assert!(!restarts_with(&controller, &clock_sync));

    assert_eq!(clock_sync.reads.load(Ordering::SeqCst), 2);
    assert_eq!(controller.calls("restart"), 0);
    assert_eq!(controller.status()["update"]["step"], "readyToRestart");
    HostLock::look(controller.home.path()).expect("the host is free");
}

#[test]
fn a_start_that_can_not_begin_is_tried_once_in_each_window() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    controller.world.docker_down.store(true, Ordering::SeqCst);
    assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));
    let status = controller.status();
    assert_eq!(
        status["lastUpdateResult"]["error"],
        "Docker does not answer"
    );
    assert_eq!(status["restartExpectedAt"], "2026-07-03T03:00:00Z");

    controller.world.docker_down.store(false, Ordering::SeqCst);

    for minute in ["03:01", "03:30", "04:30"] {
        assert!(!restarts_at(
            &controller,
            &format!("2026-07-02T{minute}:00Z")
        ));
    }
    assert!(restarts_at(&controller, "2026-07-03T03:00:00Z"));
}

#[test]
fn a_restart_that_failed_is_prepared_again_but_waits_for_the_next_window() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    controller.os.slots.fail_next("restart into spare");
    assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));
    assert_eq!(controller.status().get("update"), None);

    clock_reads(&controller, "2026-07-02T04:05:00Z");
    controller.tick().unwrap();

    assert_eq!(controller.status()["update"]["step"], "readyToRestart");
    assert!(!restarts_at(&controller, "2026-07-02T04:06:00Z"));
    assert!(restarts_at(&controller, "2026-07-03T03:00:00Z"));
}

#[test]
fn a_restart_that_failed_while_docker_was_down_waits_for_the_next_window() {
    for docker_stops_at in ["slots restart into spare", "stop postgres"] {
        let controller = ready_at("2026-07-01T12:00:00Z");
        let world = Arc::clone(&controller.world);
        *controller.world.observer.lock().unwrap() = Some(Box::new(move || {
            let last = world.log.lock().unwrap().last().cloned().unwrap();
            if last.starts_with(docker_stops_at) {
                world.docker_down.store(true, Ordering::SeqCst);
            }
        }));
        controller.os.slots.fail_next("restart into spare");
        assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));
        assert_eq!(controller.status()["lastUpdateResult"]["outcome"], "failed");
        let asked = controller.calls("restart into spare");

        *controller.world.observer.lock().unwrap() = None;
        controller.os.slots.stop_failing();
        controller.world.docker_down.store(false, Ordering::SeqCst);
        clock_reads(&controller, "2026-07-02T03:10:00Z");
        assert_eq!(lived(|| controller.tick()), Some(Ok(false)));

        assert!(controller.world.containers_run(), "{docker_stops_at}");
        assert!(!restarts_at(&controller, "2026-07-02T03:11:00Z"));
        assert_eq!(controller.calls("restart into spare"), asked);
        assert!(restarts_at(&controller, "2026-07-03T03:00:00Z"));
    }
}

#[test]
fn a_ready_release_that_is_no_longer_offered_is_dropped_instead_of_started() {
    let withdrawn = OsManifest {
        issued_at: 2,
        withdrawn: vec![offer("0.4.0").os_version],
        ..offer("0.4.0")
    };
    let newer = OsManifest {
        issued_at: 2,
        ..offer("0.5.0")
    };
    for manifest in [withdrawn, newer] {
        let controller = ready_at("2026-07-01T12:00:00Z");
        controller.offer(&manifest);

        assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));

        assert_eq!(controller.status().get("update"), None);
        assert_eq!(controller.calls("restart"), 0);
    }
}

#[test]
fn a_release_from_the_channel_that_was_left_does_not_restart_the_controller() {
    let controller = Controller::offering("0.4.0");
    let switch = |channel| {
        let dir = controller.home.path();
        controller
            .daemon
            .with_env(|env| save_channel(dir, channel, env))
            .unwrap();
    };
    switch(ReleaseChannel::Canary);
    controller.offer(&OsManifest {
        channel: ReleaseChannel::Canary,
        ..offer("0.4.0")
    });
    clock_reads(&controller, "2026-07-01T02:30:00Z");
    controller.tick().unwrap();
    assert_eq!(controller.status()["update"]["step"], "readyToRestart");

    controller.offer(&offer("0.3.0"));
    switch(ReleaseChannel::Stable);

    assert!(!restarts_at(&controller, "2026-07-01T03:00:00Z"));
    assert_eq!(controller.status().get("update"), None);
}

#[test]
fn a_channel_that_can_not_be_read_holds_the_restart_back_but_a_lost_connection_does_not() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    let forged = signed_os(&offer("0.4.0"), &other_signing_key());
    *controller.os.served.lock().unwrap() = Ok(Some(forged));
    assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));
    assert_eq!(controller.status()["update"]["step"], "readyToRestart");

    let offline = crate::ManifestHostError::Unavailable("offline".to_string());
    *controller.os.served.lock().unwrap() = Err(offline);

    assert!(restarts_at(&controller, "2026-07-02T03:01:00Z"));
}

#[test]
fn the_channel_is_read_only_when_a_restart_is_about_to_happen() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    let reads = Arc::new(AtomicU64::new(0));
    let counted = Arc::clone(&reads);
    *controller.os.on_fetch.lock().unwrap() = Some(Box::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
    }));

    for waits in ["2026-07-01T12:01:00Z", "2026-07-02T02:59:00Z"] {
        assert!(!restarts_at(&controller, waits));
    }
    let backup = HostLock::acquire(controller.home.path(), HostJob::Backup).unwrap();
    assert!(!restarts_at(&controller, "2026-07-02T03:00:00Z"));
    drop(backup);
    assert_eq!(reads.load(Ordering::SeqCst), 0);

    assert!(restarts_at(&controller, "2026-07-02T03:01:00Z"));
    assert_eq!(reads.load(Ordering::SeqCst), 1);
}

#[test]
fn nothing_restarts_without_a_release_that_is_ready() {
    let controller = Controller::offering("0.4.0");
    assert!(!restarts_at(&controller, "2026-07-01T03:00:00Z"));

    controller
        .world
        .kill("downloaded half", 1, || controller.tick());

    assert!(!restarts_at(&controller, "2026-07-01T03:01:00Z"));
    assert_eq!(controller.calls("restart"), 0);
    assert_eq!(controller.status().get("restartExpectedAt"), None);
}

#[test]
fn the_window_that_is_set_is_kept_and_followed() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    let update_window = json!({ "start": "14:30", "end": "16:00", "timezone": BERLIN });
    let mut request = update_window.clone();
    request["op"] = "setUpdateWindow".into();

    assert_eq!(
        ask(&controller, request),
        json!({ "ok": true, "updateWindow": update_window })
    );

    let status = controller.status();
    assert_eq!(status["updateWindow"], update_window);
    assert_eq!(status["restartExpectedAt"], "2026-07-01T12:30:00Z");
    assert!(restarts_at(&controller, "2026-07-01T12:30:00Z"));
}

#[test]
fn a_window_that_is_refused_leaves_the_one_that_is_kept() {
    let controller = ready_at("2026-07-01T12:00:00Z");
    for (start, end, timezone, error) in [
        (
            "3 am",
            "05:00",
            "UTC",
            "the Update window's times must be HH:MM, 00:00 to 23:59",
        ),
        (
            "03:00",
            "03:30",
            "UTC",
            "the Update window must last at least 1 hour",
        ),
        (
            "03:00",
            "05:00",
            "Mars/Base",
            "the Update window's timezone is not known",
        ),
    ] {
        let request = json!({
            "op": "setUpdateWindow", "start": start, "end": end, "timezone": timezone,
        });
        assert_eq!(
            ask(&controller, request),
            json!({ "ok": false, "error": error })
        );
    }
    assert!(!controller.home.path().join(WINDOW_FILE).exists());
}
