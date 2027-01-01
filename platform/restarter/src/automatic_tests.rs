use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use updater::{HostJob, HostLock};

use super::{AutomaticRestarts, LOOK_EVERY};
use crate::fake_host::{BOOTED_AT, FakeHost};
use crate::host::{Answer, Host};
use crate::restarter::{Accepted, Latest, Outcome, RESTART_WINDOW, Restarter, Trigger, running};
use crate::service::Service;
use crate::test_dir::TestDir;

struct Home {
    dir: TestDir,
    host: FakeHost,
    restarter: Arc<Restarter>,
    automatic: AutomaticRestarts,
}

impl Home {
    fn up() -> Self {
        let host = FakeHost::new();
        host.hold_the_clock();
        for service in Service::ALL {
            host.runs(service);
            host.answers(service, Answer::Yes);
        }
        Self::over(TestDir::new(), host)
    }

    fn over(dir: TestDir, host: FakeHost) -> Self {
        let restarter = Arc::new(Restarter::open(dir.path(), Box::new(host.clone())));
        Self {
            automatic: AutomaticRestarts::new(Arc::clone(&restarter)),
            restarter,
            host,
            dir,
        }
    }

    fn with_a_new_restarter(self) -> Self {
        Self::over(self.dir, self.host)
    }

    fn hangs(&self, service: Service) {
        self.host.answers(service, Answer::No);
    }

    fn look(&mut self) {
        self.host.pass(LOOK_EVERY);
        self.automatic.look();
        self.wait_until_it_sleeps();
        let records = self.restarter.records();
        if running(&records).is_some_and(|service| {
            let window_ends = records[&service].latest.started_at + RESTART_WINDOW.as_secs();
            let answers = self.host.read(&[service])[&service].answers;
            answers == Answer::Yes || self.host.unix_time() >= window_ends
        }) {
            self.host.release_the_clock();
            self.wait_until(|home| home.restarting().is_none());
            self.host.hold_the_clock();
        }
    }

    fn pass(&mut self, minutes: u64) {
        let until = self.host.uptime() + Duration::from_secs(minutes * 60);
        while self.host.uptime() < until {
            self.look();
        }
    }

    fn wait_until_it_sleeps(&self) {
        self.wait_until(|home| home.restarting().is_none() || home.host.asleep());
    }

    fn wait_until(&self, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !done(self) {
            assert!(Instant::now() < deadline, "the restart never settled");
            std::thread::yield_now();
        }
    }

    fn restarting(&self) -> Option<Latest> {
        let records = self.restarter.records();
        running(&records).map(|service| records[&service].latest)
    }

    fn restarts(&self) -> Vec<(u64, Service)> {
        self.host
            .restarted_at()
            .into_iter()
            .map(|(at, service)| (at.as_secs() / 60, service))
            .collect()
    }

    fn minutes_between_restarts(&self) -> Vec<u64> {
        self.host
            .restarted_at()
            .windows(2)
            .map(|pair| (pair[1].0 - pair[0].0).as_secs() / 60)
            .collect()
    }

    fn gave_up(&self, service: Service) -> bool {
        self.restarter.records()[&service].gave_up()
    }

    fn owner_restarts(&self, service: Service) {
        self.restarter.restart(service, Trigger::Owner).unwrap();
        self.wait_until_it_sleeps();
    }

    fn latest(&self, service: Service) -> Latest {
        self.restarter.records()[&service].latest
    }
}

#[test]
fn every_service_that_hangs_is_restarted_after_5_minutes() {
    for service in Service::ALL {
        let mut home = Home::up();
        home.pass(10);
        assert_eq!(home.restarts(), []);

        home.hangs(service);
        home.host
            .comes_back_after(service, Duration::from_secs(6 * 60));
        home.pass(20);

        assert_eq!(home.restarts(), [(15, service)]);
        let latest = home.latest(service);
        assert_eq!(latest.trigger, Trigger::Automatic);
        assert!(matches!(latest.outcome, Outcome::Worked { .. }));
        assert!(!home.gave_up(service));
    }
}

#[test]
fn a_service_that_stays_down_is_tried_after_15_and_45_more_minutes_and_then_left() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);

    home.pass(66);
    assert!(!home.gave_up(Service::Zigbee), "the third is still running");
    home.pass(24 * 60);

    let tries = [
        (5, Service::Zigbee),
        (20, Service::Zigbee),
        (65, Service::Zigbee),
    ];
    assert_eq!(home.restarts(), tries);
    assert!(home.gave_up(Service::Zigbee));

    let mut home = home.with_a_new_restarter();
    home.pass(2 * 60);
    assert_eq!(home.restarts(), tries);
    assert!(home.gave_up(Service::Zigbee));
}

#[test]
fn a_service_that_answers_even_once_is_tried_three_times_again() {
    let mut home = Home::up();
    home.hangs(Service::Valkey);
    home.pass(90);
    assert!(home.gave_up(Service::Valkey));

    home.host.answers(Service::Valkey, Answer::Yes);
    home.look();
    assert!(!home.gave_up(Service::Valkey));
    assert!(matches!(
        home.latest(Service::Valkey).outcome,
        Outcome::Failed { .. }
    ));
    home.hangs(Service::Valkey);
    let mut home = home.with_a_new_restarter();
    home.pass(90);

    assert_eq!(home.restarts()[3], (95, Service::Valkey));
    assert_eq!(home.minutes_between_restarts()[3..], [15, 45]);
    assert!(home.gave_up(Service::Valkey));
}

#[test]
fn a_service_that_hangs_again_right_after_a_restart_worked_waits_5_minutes_not_15() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);
    home.pass(5);
    let host = home.host.clone();
    home.host
        .during_the_next_read(move || host.answers(Service::Zigbee, Answer::Yes));
    home.look();
    assert!(matches!(
        home.latest(Service::Zigbee).outcome,
        Outcome::Worked { .. }
    ));

    home.hangs(Service::Zigbee);
    home.pass(6);

    assert_eq!(
        home.restarts(),
        [(5, Service::Zigbee), (10, Service::Zigbee)]
    );
}

#[test]
fn a_look_during_a_restart_does_not_decide_how_it_went() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);
    home.pass(66);
    assert!(home.restarting().is_some());

    home.host.answers(Service::Zigbee, Answer::Yes);
    home.automatic.look();
    home.hangs(Service::Zigbee);
    home.pass(3);

    assert_eq!(home.restarts().len(), 3);
    assert!(home.gave_up(Service::Zigbee));
}

#[test]
fn an_owners_restart_gives_a_service_three_more_tries() {
    let mut home = Home::up();
    home.hangs(Service::Matter);
    home.pass(90);
    assert!(home.gave_up(Service::Matter));

    home.owner_restarts(Service::Matter);
    assert!(!home.gave_up(Service::Matter));
    home.pass(100);

    assert_eq!(home.restarts()[3], (90, Service::Matter));
    assert_eq!(home.minutes_between_restarts()[3..], [7, 15, 45]);
    assert!(home.gave_up(Service::Matter));
}

#[test]
fn a_restart_command_that_fails_at_once_counts_as_a_try() {
    let mut home = Home::up();
    home.hangs(Service::Archiver);
    home.host.on_restart(|_, _| Err("no".into()));
    home.pass(4);
    home.owner_restarts(Service::Archiver);

    home.pass(80);

    assert_eq!(
        home.restarts(),
        [
            (4, Service::Archiver),
            (9, Service::Archiver),
            (24, Service::Archiver),
            (69, Service::Archiver),
        ]
    );
    assert!(home.gave_up(Service::Archiver));
}

#[test]
fn a_new_restarter_counts_the_tries_before_it_and_waits_afresh() {
    let mut home = Home::up();
    home.hangs(Service::Updater);
    home.pass(12);
    let mut home = home.with_a_new_restarter();
    home.pass(20);
    assert_eq!(
        home.restarts(),
        [(5, Service::Updater), (27, Service::Updater)]
    );

    let mut home = home.with_a_new_restarter();
    home.pass(120);

    assert_eq!(home.restarts()[2..], [(77, Service::Updater)]);
    assert!(home.gave_up(Service::Updater));
}

#[test]
fn a_restarter_that_dies_during_a_restart_counts_it() {
    let mut home = Home::up();
    home.hangs(Service::MqttBroker);
    home.pass(65);
    home.pass(1);
    assert!(home.restarting().is_some());

    let home = home.with_a_new_restarter();

    assert!(home.gave_up(Service::MqttBroker));
}

#[test]
fn restarts_saved_before_tries_were_counted_are_kept() {
    let home = Home::up();
    let saved = home.dir.path().join("restarter/state.json");
    std::fs::create_dir_all(saved.parent().unwrap()).unwrap();
    let latest = json!({
        "trigger": "owner",
        "startedAt": BOOTED_AT,
        "outcome": "failed",
        "finishedAt": BOOTED_AT + 120,
    });
    std::fs::write(
        &saved,
        json!({ "zigbee": { "latest": latest, "gaveUp": false } }).to_string(),
    )
    .unwrap();

    let mut home = home.with_a_new_restarter();
    assert_eq!(
        serde_json::to_value(home.latest(Service::Zigbee)).unwrap(),
        latest
    );
    home.hangs(Service::Zigbee);
    home.pass(6);

    assert_eq!(home.restarts(), [(5, Service::Zigbee)]);
    let state: Value = serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
    assert_eq!(state["zigbee"]["attempts"], 1);
}

#[test]
fn a_service_that_answers_within_the_5_minutes_starts_them_again() {
    let mut home = Home::up();
    home.hangs(Service::Core);
    home.pass(4);
    home.host.answers(Service::Core, Answer::Yes);
    home.look();
    home.hangs(Service::Core);
    home.pass(7);

    assert_eq!(home.restarts(), [(9, Service::Core)]);
}

#[test]
fn a_status_it_cannot_read_is_not_down() {
    let mut home = Home::up();
    home.host.answers(Service::Postgresql, Answer::Unknown);
    home.pass(60);
    assert_eq!(home.restarts(), []);

    home.hangs(Service::Postgresql);
    home.pass(4);
    home.host.answers(Service::Postgresql, Answer::Unknown);
    home.look();
    home.hangs(Service::Postgresql);
    home.pass(7);

    assert_eq!(home.restarts(), [(69, Service::Postgresql)]);
}

#[test]
fn a_crash_loop_and_a_stopped_service_are_left_alone() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);
    home.hangs(Service::Matter);
    home.host.is_stopped(Service::Matter);
    for _ in 0..30 {
        home.pass(2);
        home.host.runs(Service::Zigbee);
    }
    assert_eq!(home.restarts(), []);

    home.pass(6);
    assert_eq!(home.restarts(), [(65, Service::Zigbee)]);
}

#[test]
fn a_crash_loop_after_a_try_keeps_the_count_and_waits_until_it_hangs() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);
    home.pass(10);
    for _ in 0..20 {
        home.host.runs(Service::Zigbee);
        home.pass(1);
    }
    assert_eq!(home.restarts(), [(5, Service::Zigbee)]);

    home.pass(100);

    assert_eq!(
        home.restarts()[1..],
        [(34, Service::Zigbee), (79, Service::Zigbee)]
    );
    assert!(home.gave_up(Service::Zigbee));
}

#[test]
fn a_service_waits_for_the_one_it_depends_on() {
    for (dependency, dependent) in [
        (Service::Postgresql, Service::Core),
        (Service::MqttBroker, Service::Zigbee),
        (Service::MqttBroker, Service::Matter),
        (Service::Core, Service::Zigbee),
        (Service::Core, Service::Matter),
    ] {
        let mut home = Home::up();
        home.hangs(dependent);
        home.pass(3);
        home.hangs(dependency);
        home.host
            .comes_back_after(dependency, Duration::from_secs(6 * 60));
        home.pass(13);

        assert_eq!(
            home.restarts(),
            [(8, dependency), (14, dependent)],
            "{dependency:?}"
        );
    }
}

#[test]
fn an_adapter_is_not_restarted_while_core_or_the_broker_is_not_known_to_answer() {
    for dependency in [Service::Core, Service::MqttBroker] {
        for answer in [Answer::No, Answer::Unknown] {
            let mut home = Home::up();
            home.host.is_stopped(dependency);
            home.host.answers(dependency, answer);
            home.hangs(Service::Zigbee);
            home.hangs(Service::Matter);

            home.pass(60);

            assert_eq!(home.restarts(), [], "{dependency:?} {answer:?}");
        }
    }
}

#[test]
fn services_that_hang_together_are_restarted_one_at_a_time() {
    let mut home = Home::up();
    home.hangs(Service::Valkey);
    home.hangs(Service::Archiver);

    home.pass(6);
    assert_eq!(home.restarts(), [(5, Service::Valkey)]);
    home.pass(3);

    assert_eq!(
        home.restarts(),
        [(5, Service::Valkey), (7, Service::Archiver)]
    );
}

#[test]
fn a_job_on_the_host_stops_restarts_and_the_time_down_is_counted_afresh() {
    for job in [
        HostJob::Update,
        HostJob::OsUpdate,
        HostJob::Backup,
        HostJob::Restore,
    ] {
        let mut home = Home::up();
        home.hangs(Service::LogReader);
        home.pass(4);
        let held = HostLock::try_acquire(home.dir.path(), job).unwrap();
        home.pass(30);
        assert_eq!(home.restarts(), []);
        drop(held);
        home.pass(4);
        assert_eq!(home.restarts(), []);

        home.pass(2);
        assert_eq!(home.restarts(), [(39, Service::LogReader)], "{job:?}");
    }
}

#[test]
fn maintenance_mode_stops_restarts_and_the_time_down_is_counted_afresh() {
    let mut home = Home::up();
    home.hangs(Service::Core);
    home.pass(4);
    updater::set_maintenance_flag(home.dir.path(), true).unwrap();
    home.pass(30);
    updater::set_maintenance_flag(home.dir.path(), false).unwrap();
    home.pass(4);
    assert_eq!(home.restarts(), []);

    home.pass(2);
    assert_eq!(home.restarts(), [(39, Service::Core)]);
}

#[test]
fn a_job_that_starts_while_it_looks_wins_and_the_try_does_not_count() {
    let mut home = Home::up();
    home.hangs(Service::Core);
    home.pass(5);
    let dir = home.dir.path().to_path_buf();
    let (hold, held) = std::sync::mpsc::channel();
    home.host.during_the_next_read(move || {
        hold.send(HostLock::try_acquire(&dir, HostJob::Backup).unwrap())
            .unwrap();
    });
    home.look();
    drop(held.recv().unwrap());
    assert_eq!(home.restarts(), []);
    assert!(home.restarter.records().is_empty());

    home.pass(4);
    assert_eq!(home.restarts(), []);
    home.pass(2);
    assert_eq!(home.restarts(), [(10, Service::Core)]);
}

#[test]
fn a_service_an_owner_brought_back_while_it_looked_is_not_restarted_again() {
    let mut home = Home::up();
    home.hangs(Service::Zigbee);
    home.pass(5);
    let restarter = Arc::clone(&home.restarter);
    let host = home.host.clone();
    home.host.during_the_next_read(move || {
        host.answers(Service::Zigbee, Answer::Yes);
        assert_eq!(
            restarter.restart(Service::Zigbee, Trigger::Owner),
            Ok(Accepted::Started)
        );
        while running(&restarter.records()).is_some() {
            std::thread::yield_now();
        }
    });

    home.pass(10);

    assert_eq!(home.restarts(), [(5, Service::Zigbee)]);
    assert_eq!(home.latest(Service::Zigbee).trigger, Trigger::Owner);
}

#[test]
fn an_answer_read_during_the_last_try_does_not_undo_giving_up() {
    let mut home = Home::up();
    home.hangs(Service::MqttBroker);
    home.pass(65);
    home.pass(1);
    assert!(home.restarting().is_some());
    home.host.answers(Service::MqttBroker, Answer::Yes);
    let restarter = Arc::clone(&home.restarter);
    let host = home.host.clone();
    home.host.during_the_next_read(move || {
        host.answers(Service::MqttBroker, Answer::No);
        host.release_the_clock();
        while running(&restarter.records()).is_some() {
            std::thread::yield_now();
        }
        host.hold_the_clock();
    });

    home.automatic.look();

    assert!(home.gave_up(Service::MqttBroker));
}

#[test]
fn an_answer_that_comes_after_the_window_is_too_late() {
    let home = Home::up();
    let host = home.host.clone();
    home.host.during_the_next_read(move || {
        host.pass(RESTART_WINDOW + Duration::from_secs(1));
    });

    home.restarter
        .restart(Service::Zigbee, Trigger::Owner)
        .unwrap();
    home.wait_until(|home| home.restarting().is_none());

    assert!(matches!(
        home.latest(Service::Zigbee).outcome,
        Outcome::Failed { .. }
    ));
}
