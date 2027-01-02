use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use chrono::{DateTime, Utc};
use nemu_home::restarter_control::{
    LatestRestart, RestartAccepted, RestartOutcome, RestartRefusal, RestartTrigger,
    RestarterControl, ServiceRestarts,
};
use nemu_home::system::Service;
use serde::Deserialize;
use serde_json::{Value, json};

pub const DEFAULT_RESTARTER_SOCKET: &str = "/run/nemu-updater/restarter.sock";
const PING_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

pub struct SocketRestarter {
    socket: PathBuf,
}

impl SocketRestarter {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
        }
    }

    fn ask(&self, request: &Value, timeout: Duration) -> io::Result<Value> {
        let mut stream = UnixStream::connect(&self.socket)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        stream.write_all(format!("{request}\n").as_bytes())?;
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }
}

impl SocketRestarter {
    fn owner_restart_since(&self, service: Service, asked_at: i64) -> bool {
        self.service_restarts()
            .get(&service)
            .is_some_and(|ServiceRestarts { latest, .. }| {
                latest.trigger == RestartTrigger::Owner && latest.started_at.timestamp() >= asked_at
            })
    }
}

fn epoch_seconds(seconds: i64) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp(seconds, 0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    latest: Latest,
    #[serde(default)]
    gave_up: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Latest {
    trigger: RestartTrigger,
    started_at: i64,
    outcome: RestartOutcome,
    #[serde(default)]
    finished_at: Option<i64>,
}

fn restarts_of(record: &Value) -> Option<ServiceRestarts> {
    let Record { latest, gave_up } = Record::deserialize(record).ok()?;
    Some(ServiceRestarts {
        latest: LatestRestart {
            trigger: latest.trigger,
            started_at: epoch_seconds(latest.started_at)?,
            outcome: latest.outcome,
            finished_at: latest.finished_at.and_then(epoch_seconds),
        },
        gave_up,
    })
}

fn refusal_of(answer: &Value) -> RestartRefusal {
    let error = &answer["error"];
    match error["code"].as_str().unwrap_or_default() {
        "updateRunning" => RestartRefusal::UpdateRunning,
        "osUpdateRunning" => RestartRefusal::OsUpdateRunning,
        "backupRunning" => RestartRefusal::BackupRunning,
        "restoreRunning" => RestartRefusal::RestoreRunning,
        "inMaintenance" => RestartRefusal::InMaintenance,
        "restartRunning" => RestartRefusal::RestartRunning,
        _ => RestartRefusal::Failed(
            error["message"]
                .as_str()
                .unwrap_or("it gave no reason")
                .to_string(),
        ),
    }
}

impl RestarterControl for SocketRestarter {
    fn answers(&self) -> bool {
        self.ask(&json!({ "op": "ping" }), PING_TIMEOUT)
            .is_ok_and(|answer| answer["ok"] == true)
    }

    fn restart(&self, service: Service) -> Result<RestartAccepted, RestartRefusal> {
        let asked_at = Utc::now().timestamp();
        let answer = self
            .ask(
                &json!({ "op": "restart", "service": service }),
                REQUEST_TIMEOUT,
            )
            .or_else(|_| {
                self.owner_restart_since(service, asked_at)
                    .then(|| json!({ "ok": true }))
                    .ok_or(RestartRefusal::Unavailable)
            })?;
        if answer["ok"] != true {
            return Err(refusal_of(&answer));
        }
        Ok(if answer["joined"] == true {
            RestartAccepted::Joined
        } else {
            RestartAccepted::Started
        })
    }

    fn service_restarts(&self) -> HashMap<Service, ServiceRestarts> {
        let Ok(answer) = self.ask(&json!({ "op": "latest" }), PING_TIMEOUT) else {
            return HashMap::new();
        };
        answer["services"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(name, record)| {
                let service = serde_json::from_value(Value::String(name.clone())).ok()?;
                Some((service, restarts_of(record)?))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    use chrono::DateTime;
    use nemu_home::restarter_control::{
        LatestRestart, RestartAccepted, RestartOutcome, RestartRefusal, RestartTrigger,
        RestarterControl, ServiceRestarts,
    };
    use nemu_home::system::Service;
    use serde_json::{Value, json};
    use updater::{HostJob, HostLock};

    use super::SocketRestarter;

    fn fake_restarter(answer: &'static str) -> (PathBuf, JoinHandle<Value>) {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = PathBuf::from(format!(
            "/tmp/nemu-core-restarter-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("restarter.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let asked = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            stream.write_all(answer.as_bytes()).unwrap();
            serde_json::from_str(&line).unwrap()
        });
        (socket, asked)
    }

    #[test]
    fn a_pinged_restarter_answers() {
        let (socket, asked) = fake_restarter("{\"ok\":true}\n");

        assert!(SocketRestarter::new(&socket).answers());
        assert_eq!(asked.join().unwrap(), json!({ "op": "ping" }));
    }

    #[test]
    fn a_restarter_that_refuses_its_ping_or_hangs_up_does_not_answer() {
        for answer in [
            "{\"ok\":false,\"error\":{\"code\":\"badRequest\",\"message\":\"unknown op\"}}\n",
            "",
        ] {
            let (socket, _asked) = fake_restarter(answer);

            assert!(!SocketRestarter::new(&socket).answers(), "{answer:?}");
        }
    }

    #[test]
    fn a_missing_restarter_does_not_answer() {
        assert!(!SocketRestarter::new("/nonexistent/restarter.sock").answers());
    }

    fn answered_with(answer: &'static str) -> (SocketRestarter, JoinHandle<Value>) {
        let (socket, asked) = fake_restarter(answer);
        (SocketRestarter::new(socket), asked)
    }

    #[test]
    fn a_restart_asks_for_the_service_and_says_whether_it_joined_one() {
        for (answer, accepted) in [
            ("{\"ok\":true,\"joined\":false}\n", RestartAccepted::Started),
            ("{\"ok\":true,\"joined\":true}\n", RestartAccepted::Joined),
        ] {
            let (restarter, asked) = answered_with(answer);

            assert_eq!(restarter.restart(Service::MqttBroker), Ok(accepted));
            assert_eq!(
                asked.join().unwrap(),
                json!({ "op": "restart", "service": "mqttBroker" })
            );
        }
    }

    #[test]
    fn a_restart_nobody_answers_is_unavailable() {
        assert_eq!(
            SocketRestarter::new("/nonexistent/restarter.sock").restart(Service::Zigbee),
            Err(RestartRefusal::Unavailable)
        );
        assert_eq!(
            answered_with("").0.restart(Service::Zigbee),
            Err(RestartRefusal::Unavailable)
        );
    }

    #[test]
    fn a_restart_whose_reply_is_lost_counts_when_the_restarter_started_it() {
        for (started_in, accepted) in [
            (0, Ok(RestartAccepted::Started)),
            (-60, Err(RestartRefusal::Unavailable)),
        ] {
            let dir = PathBuf::from(format!(
                "/tmp/nemu-core-lost-reply-{}{started_in}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let socket = dir.join("restarter.sock");
            let listener = UnixListener::bind(&socket).unwrap();
            std::thread::spawn(move || {
                let mut line = String::new();
                let (lost, _) = listener.accept().unwrap();
                BufReader::new(&lost).read_line(&mut line).unwrap();
                drop(lost);
                let (mut stream, _) = listener.accept().unwrap();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let latest = json!({
                    "trigger": "owner",
                    "startedAt": chrono::Utc::now().timestamp() + started_in,
                    "outcome": "running",
                });
                let answer = json!({ "ok": true, "services": { "zigbee": { "latest": latest } } });
                stream.write_all(format!("{answer}\n").as_bytes()).unwrap();
            });

            assert_eq!(
                SocketRestarter::new(&socket).restart(Service::Zigbee),
                accepted
            );
        }
    }

    #[test]
    fn a_restarter_that_keeps_no_restarts_has_none() {
        for answer in [
            "{\"ok\":false,\"error\":{\"code\":\"badRequest\",\"message\":\"unknown op\"}}\n",
            "{\"ok\":true,\"services\":{\"wifi6\":{},\"zigbee\":{\"latest\":\"soon\"}}}\n",
            "",
        ] {
            assert!(
                answered_with(answer).0.service_restarts().is_empty(),
                "{answer}"
            );
        }
    }

    struct Stack {
        answers: AtomicBool,
    }

    struct StackHost(Arc<Stack>);

    impl restarter::Host for StackHost {
        fn read(
            &self,
            services: &[restarter::Service],
        ) -> BTreeMap<restarter::Service, restarter::Reading> {
            let answers = if self.0.answers.load(Ordering::SeqCst) {
                restarter::Answer::Yes
            } else {
                restarter::Answer::No
            };
            services
                .iter()
                .map(|service| {
                    (
                        *service,
                        restarter::Reading {
                            instance: None,
                            answers,
                        },
                    )
                })
                .collect()
        }

        fn restart(&self, _: restarter::Service, _: Duration) -> Result<(), String> {
            Ok(())
        }

        fn unix_time(&self) -> u64 {
            1_798_000_000
        }

        fn uptime(&self) -> Duration {
            Duration::ZERO
        }

        fn sleep(&self, _: Duration) {
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    struct RealRestarter {
        dir: PathBuf,
        stack: Arc<Stack>,
    }

    impl RealRestarter {
        fn start(name: &str) -> (Self, SocketRestarter) {
            let dir = PathBuf::from(format!("/tmp/nemu-core-real-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let stack = Arc::new(Stack {
                answers: AtomicBool::new(false),
            });
            let socket = dir.join(restarter::daemon::SOCKET_PATH);
            std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
            let listener = UnixListener::bind(&socket).unwrap();
            let restarter = Arc::new(restarter::Restarter::open(
                &dir,
                Box::new(StackHost(Arc::clone(&stack))),
            ));
            std::thread::spawn(move || restarter::daemon::serve(listener, restarter));
            (Self { dir, stack }, SocketRestarter::new(socket))
        }
    }

    impl Drop for RealRestarter {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn the_real_restarter_restarts_what_core_lets_an_owner_restart_and_says_how_it_went() {
        let (real, core) = RealRestarter::start("restarts");
        assert!(core.answers());
        assert!(core.service_restarts().is_empty());

        assert_eq!(core.restart(Service::Zigbee), Ok(RestartAccepted::Started));
        assert_eq!(core.restart(Service::Zigbee), Ok(RestartAccepted::Joined));
        assert_eq!(
            core.restart(Service::Matter),
            Err(RestartRefusal::RestartRunning)
        );
        let started_at = DateTime::from_timestamp(1_798_000_000, 0).unwrap();
        let running = LatestRestart {
            trigger: RestartTrigger::Owner,
            started_at,
            outcome: RestartOutcome::Running,
            finished_at: None,
        };
        assert_eq!(
            core.service_restarts(),
            HashMap::from([(
                Service::Zigbee,
                ServiceRestarts {
                    latest: running,
                    gave_up: false,
                }
            )])
        );

        real.stack.answers.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(5);
        while core.service_restarts()[&Service::Zigbee].latest == running {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            core.service_restarts()[&Service::Zigbee].latest,
            LatestRestart {
                outcome: RestartOutcome::Worked,
                finished_at: Some(started_at),
                ..running
            }
        );
    }

    #[test]
    fn core_offers_exactly_the_services_the_real_restarter_restarts_by_hand() {
        for service in restarter::Service::ALL {
            let same: Service =
                serde_json::from_value(serde_json::to_value(service).unwrap()).unwrap();
            assert_eq!(same.restarts_by_hand(), service.row().manual, "{service:?}");
        }
    }

    #[test]
    fn the_real_restarter_says_which_job_holds_the_host() {
        let (real, core) = RealRestarter::start("refuses");
        for (job, refusal) in [
            (HostJob::Update, RestartRefusal::UpdateRunning),
            (HostJob::OsUpdate, RestartRefusal::OsUpdateRunning),
            (HostJob::Backup, RestartRefusal::BackupRunning),
            (HostJob::Restore, RestartRefusal::RestoreRunning),
        ] {
            let held = HostLock::try_acquire(&real.dir, job).unwrap();
            assert_eq!(core.restart(Service::Valkey), Err(refusal), "{job:?}");
            drop(held);
        }
        std::fs::write(real.dir.join("updater/maintenance"), "1").unwrap();
        assert_eq!(
            core.restart(Service::Valkey),
            Err(RestartRefusal::InMaintenance)
        );
    }
}
