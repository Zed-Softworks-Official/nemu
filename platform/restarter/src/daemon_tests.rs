use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use updater::{HostJob, HostLock, HostLockError};

use super::{SOCKET_PATH, serve};
use crate::fake_host::{BOOTED_AT, FakeHost};
use crate::host::Answer;
use crate::restarter::Restarter;
use crate::service::Service;
use crate::test_dir::TestDir;

const BY_HAND: [&str; 7] = [
    "mqttBroker",
    "valkey",
    "zigbee",
    "matter",
    "updater",
    "logReader",
    "archiver",
];

struct Daemon {
    dir: TestDir,
    host: FakeHost,
}

impl Daemon {
    fn start() -> Self {
        let daemon = Self {
            dir: TestDir::new(),
            host: FakeHost::new(),
        };
        daemon.run();
        daemon
    }

    fn run(&self) {
        let restarter = Restarter::open(self.dir.path(), Box::new(self.host.clone()));
        let listener = updater::bind_control_socket(
            &self.dir.path().join(SOCKET_PATH),
            updater::DEFAULT_CLIENT_UID,
        )
        .unwrap();
        std::thread::spawn(move || serve(listener, Arc::new(restarter)));
    }

    fn ask(&self, request: &str) -> Value {
        let mut stream = UnixStream::connect(self.dir.path().join(SOCKET_PATH)).unwrap();
        stream.write_all(format!("{request}\n").as_bytes()).unwrap();
        let mut answer = String::new();
        BufReader::new(stream).read_line(&mut answer).unwrap();
        serde_json::from_str(&answer).unwrap_or(Value::Null)
    }

    fn restart(&self, service: &str) -> Value {
        self.ask(&json!({ "op": "restart", "service": service }).to_string())
    }

    fn refusal(&self, service: &str) -> String {
        let answer = self.restart(service);
        assert_eq!(answer["ok"], false, "{service}: {answer}");
        answer["error"]["code"].as_str().unwrap().to_string()
    }

    fn services(&self) -> Value {
        self.ask(r#"{"op":"latest"}"#)["services"].clone()
    }

    fn settled(&self, service: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let latest = self.services()[service]["latest"].clone();
            if latest["outcome"] != "running" {
                return latest;
            }
            assert!(Instant::now() < deadline, "{service} never settled");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn lock(&self, job: HostJob) -> HostLock {
        HostLock::acquire(self.dir.path(), job).unwrap()
    }

    fn holder(&self) -> Option<HostJob> {
        match HostLock::try_acquire(self.dir.path(), HostJob::Backup) {
            Ok(_) => None,
            Err(HostLockError::Busy(job)) => job,
            Err(error) => panic!("{error}"),
        }
    }
}

#[test]
fn a_ping_is_answered() {
    assert_eq!(
        Daemon::start().ask(r#"{"op":"ping"}"#),
        json!({ "ok": true })
    );
}

#[test]
fn a_request_it_does_not_know_is_refused_and_the_next_one_is_answered() {
    let daemon = Daemon::start();
    for request in [
        "not json",
        r#"{"op":"restart"}"#,
        r#"{"op":"restart","container":"postgres"}"#,
        r#"{"op":"restart","service":"zigbee","unit":"docker.service"}"#,
        r#"{"op":"ping","unit":"docker.service"}"#,
    ] {
        let answer = daemon.ask(request);
        assert_eq!(answer["ok"], false, "{request}");
        assert_eq!(answer["error"]["code"], "badRequest", "{request}");
    }
    assert_eq!(daemon.ask(r#"{"op":"ping"}"#), json!({ "ok": true }));
    assert_eq!(daemon.host.restarted(), []);
}

#[test]
fn a_client_that_sends_nothing_does_not_hold_up_the_next_one() {
    let daemon = Daemon::start();
    let _silent = UnixStream::connect(daemon.dir.path().join(SOCKET_PATH)).unwrap();

    assert_eq!(daemon.ask(r#"{"op":"ping"}"#), json!({ "ok": true }));
}

#[test]
fn every_service_an_owner_can_restart_comes_back() {
    for service in BY_HAND {
        let daemon = Daemon::start();
        let name: Service = serde_json::from_value(json!(service)).unwrap();
        daemon.host.comes_back_after(name, Duration::from_secs(30));

        assert_eq!(
            daemon.restart(service),
            json!({ "ok": true, "joined": false }),
            "{service}"
        );

        assert_eq!(
            daemon.settled(service),
            json!({
                "trigger": "owner",
                "startedAt": BOOTED_AT,
                "outcome": "worked",
                "finishedAt": BOOTED_AT + 30,
            }),
            "{service}"
        );
        assert_eq!(daemon.host.restarted(), [name]);
        assert_eq!(daemon.holder(), None);
    }
}

#[test]
fn only_a_name_on_the_list_an_owner_may_restart_is_accepted() {
    let daemon = Daemon::start();
    for service in [
        "core",
        "postgresql",
        "restarter",
        "relayLink",
        "zigbee2mqtt",
        "nemu-updater.service",
        "",
    ] {
        assert_eq!(daemon.refusal(service), "badRequest", "{service:?}");
    }
    assert_eq!(daemon.host.restarted(), []);
    assert_eq!(daemon.services(), json!({}));
}

#[test]
fn a_restart_is_accepted_before_the_service_is_back_and_holds_the_host_lock() {
    let daemon = Daemon::start();
    daemon.host.hold_the_clock();
    daemon
        .host
        .comes_back_after(Service::Zigbee, Duration::from_secs(10));

    assert_eq!(daemon.restart("zigbee")["ok"], true);

    assert_eq!(
        daemon.services(),
        json!({
            "zigbee": {
                "latest": {
                    "trigger": "owner",
                    "startedAt": BOOTED_AT,
                    "outcome": "running",
                },
                "gaveUp": false,
            },
        })
    );
    assert_eq!(daemon.holder(), Some(HostJob::Restart));

    daemon.host.release_the_clock();
    assert_eq!(daemon.settled("zigbee")["outcome"], "worked");
    assert_eq!(daemon.holder(), None);
}

#[test]
fn a_service_that_is_not_back_after_two_minutes_has_failed() {
    for answer in [Answer::No, Answer::Unknown] {
        let daemon = Daemon::start();
        daemon.host.answers(Service::Matter, answer);

        daemon.restart("matter");

        assert_eq!(
            daemon.settled("matter"),
            json!({
                "trigger": "owner",
                "startedAt": BOOTED_AT,
                "outcome": "failed",
                "finishedAt": BOOTED_AT + 120,
            }),
            "{answer:?}"
        );
        assert_eq!(daemon.holder(), None);
    }
}

#[test]
fn a_restart_command_that_fails_ends_the_restart() {
    let daemon = Daemon::start();
    daemon.host.answers(Service::Valkey, Answer::Yes);
    daemon
        .host
        .on_restart(|_, _| Err("Cannot connect to the Docker daemon".into()));

    assert_eq!(daemon.restart("valkey")["ok"], true);

    assert_eq!(daemon.settled("valkey")["outcome"], "failed");
    assert_eq!(daemon.holder(), None);
}

#[test]
fn the_restart_command_gets_no_longer_than_the_restart_itself() {
    let daemon = Daemon::start();
    daemon.host.answers(Service::Updater, Answer::Yes);
    daemon.host.on_restart(|_, within| {
        assert_eq!(within, Duration::from_secs(120));
        Ok(())
    });

    daemon.restart("updater");

    assert_eq!(daemon.settled("updater")["outcome"], "worked");
}

#[test]
fn a_second_request_joins_the_restart_that_is_running() {
    let daemon = Daemon::start();
    daemon.host.hold_the_clock();

    daemon.restart("zigbee");
    assert_eq!(
        daemon.restart("zigbee"),
        json!({ "ok": true, "joined": true })
    );
    assert_eq!(daemon.refusal("matter"), "restartRunning");

    daemon.host.answers(Service::Zigbee, Answer::Yes);
    daemon.host.release_the_clock();
    daemon.settled("zigbee");
    assert_eq!(daemon.host.restarted(), [Service::Zigbee]);
}

#[test]
fn another_job_on_the_host_refuses_a_restart_with_its_name() {
    let daemon = Daemon::start();
    for (job, code) in [
        (HostJob::Update, "updateRunning"),
        (HostJob::OsUpdate, "osUpdateRunning"),
        (HostJob::Backup, "backupRunning"),
        (HostJob::Restore, "restoreRunning"),
    ] {
        let _held = daemon.lock(job);
        assert_eq!(daemon.refusal("zigbee"), code);
    }
    assert_eq!(daemon.host.restarted(), []);
    assert_eq!(daemon.services(), json!({}));

    daemon.host.answers(Service::Zigbee, Answer::Yes);
    assert_eq!(daemon.restart("zigbee")["ok"], true);
}

#[test]
fn a_job_it_does_not_know_refuses_a_restart_without_a_guess() {
    let daemon = Daemon::start();
    let _held = daemon.lock(HostJob::Update);
    std::fs::write(
        daemon.dir.path().join(updater::HOST_LOCK_FILE),
        "defragment",
    )
    .unwrap();

    assert_eq!(daemon.refusal("zigbee"), "failed");
}

#[test]
fn a_home_in_maintenance_mode_refuses_a_restart() {
    let daemon = Daemon::start();
    updater::set_maintenance_flag(daemon.dir.path(), true).unwrap();

    assert_eq!(daemon.refusal("zigbee"), "inMaintenance");

    assert_eq!(daemon.host.restarted(), []);
    assert_eq!(daemon.holder(), None);
}

#[test]
fn the_latest_restarts_survive_a_restart_of_the_restarter() {
    let daemon = Daemon::start();
    daemon.host.answers(Service::Zigbee, Answer::Yes);
    daemon.restart("zigbee");
    daemon.settled("zigbee");
    daemon.restart("matter");
    daemon.settled("matter");
    let before = daemon.services();
    assert_eq!(before["zigbee"]["latest"]["outcome"], "worked");
    assert_eq!(before["matter"]["latest"]["outcome"], "failed");

    daemon.run();

    assert_eq!(daemon.services(), before);
}

#[test]
fn a_restart_the_restarter_did_not_finish_is_settled_by_what_the_service_does_now() {
    for (answer, outcome) in [
        (Answer::Yes, "worked"),
        (Answer::No, "failed"),
        (Answer::Unknown, "failed"),
    ] {
        let daemon = Daemon::start();
        daemon.host.hold_the_clock();
        daemon.restart("archiver");
        assert_eq!(
            daemon.services()["archiver"]["latest"]["outcome"],
            "running"
        );

        daemon.host.answers(Service::Archiver, answer);
        daemon.run();

        assert_eq!(
            daemon.services()["archiver"]["latest"]["outcome"],
            outcome,
            "{answer:?}"
        );
    }
}

#[test]
fn a_service_it_gave_up_on_says_so_until_an_owner_restarts_it() {
    let daemon = Daemon::start();
    let saved = daemon.dir.path().join("restarter/state.json");
    std::fs::create_dir_all(saved.parent().unwrap()).unwrap();
    let latest = json!({
        "trigger": "automatic",
        "startedAt": BOOTED_AT,
        "outcome": "failed",
        "finishedAt": BOOTED_AT + 120,
    });
    std::fs::write(
        &saved,
        json!({
            "core": { "latest": latest, "attempts": 2 },
            "zigbee": { "latest": latest, "attempts": 3 },
        })
        .to_string(),
    )
    .unwrap();

    daemon.run();
    assert_eq!(
        daemon.services(),
        json!({
            "core": { "latest": latest, "gaveUp": false },
            "zigbee": { "latest": latest, "gaveUp": true },
        })
    );

    daemon.restart("zigbee");
    assert_eq!(daemon.settled("zigbee")["outcome"], "failed");
    assert_eq!(daemon.services()["zigbee"]["gaveUp"], false);
}

#[test]
fn saved_restarts_it_cannot_read_do_not_stop_it() {
    let daemon = Daemon::start();
    daemon.host.answers(Service::Zigbee, Answer::Yes);
    daemon.restart("zigbee");
    let zigbee = daemon.settled("zigbee");
    let saved = daemon.dir.path().join("restarter/state.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
    state["wifi"] = state["zigbee"].clone();
    state["matter"] = json!("a later shape");
    std::fs::write(&saved, state.to_string()).unwrap();

    daemon.run();
    assert_eq!(
        daemon.services(),
        json!({ "zigbee": { "latest": zigbee, "gaveUp": false } })
    );

    std::fs::write(&saved, "{\"zigb").unwrap();
    daemon.run();
    assert_eq!(daemon.services(), json!({}));
}

#[test]
fn a_restart_still_runs_when_its_record_cannot_be_saved() {
    let daemon = Daemon::start();
    std::fs::write(daemon.dir.path().join("restarter"), "in the way").unwrap();
    daemon.host.answers(Service::Zigbee, Answer::Yes);

    daemon.restart("zigbee");

    assert_eq!(daemon.settled("zigbee")["outcome"], "worked");
}
