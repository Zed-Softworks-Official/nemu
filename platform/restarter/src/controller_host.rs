use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use socket2::SockAddr;

use crate::command::run_within;
use crate::host::{Answer, Host, Reading};
use crate::inspect::{Container, UNIT_PROPERTIES, containers, units};
use crate::probe::{self, CoreHealth};
use crate::service::{Probe, Row, Service, Unit};

const PROBE_WITHIN: Duration = Duration::from_secs(5);
const LOOK_WITHIN: Duration = Duration::from_secs(10);

pub struct ControllerHost {
    dir: PathBuf,
    docker: OsString,
    systemctl: OsString,
    core: SocketAddr,
    mqtt: SocketAddr,
    valkey: SocketAddr,
    started: Instant,
    docker_error: Mutex<Option<String>>,
    systemctl_error: Mutex<Option<String>>,
}

impl ControllerHost {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        let local = |port| SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        Self {
            dir: dir.into(),
            docker: "docker".into(),
            systemctl: "systemctl".into(),
            core: local(6368),
            mqtt: local(1883),
            valkey: local(6371),
            started: Instant::now(),
            docker_error: Mutex::default(),
            systemctl_error: Mutex::default(),
        }
    }

    fn docker(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.docker);
        command.args(args).current_dir(&self.dir);
        command
    }

    fn containers(&self) -> Result<HashMap<String, Container>, String> {
        let listed = run_within(
            self.docker(&["compose", "ps", "--all", "--quiet"]),
            LOOK_WITHIN,
        )?;
        let ids: Vec<&str> = listed.split_whitespace().collect();
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut inspect = self.docker(&["inspect", "--type", "container"]);
        inspect.args(ids);
        containers(&run_within(inspect, LOOK_WITHIN)?)
    }

    fn units(&self) -> Result<HashMap<String, Option<String>>, String> {
        let mut show = Command::new(&self.systemctl);
        show.arg("show");
        for property in UNIT_PROPERTIES {
            show.args(["--property", property]);
        }
        show.args(
            Service::ALL
                .iter()
                .filter_map(|service| match service.row().unit {
                    Unit::Systemd(unit) => Some(unit),
                    Unit::Compose(_) => None,
                }),
        );
        run_within(show, LOOK_WITHIN).map(|shown| units(&shown))
    }

    fn container(&self, name: &str, seen: &Seen) -> Option<Container> {
        let containers = seen
            .containers
            .get_or_init(|| looked(self.containers(), &self.docker_error));
        Some(
            containers
                .as_ref()?
                .get(name)
                .cloned()
                .unwrap_or(Container::DOWN),
        )
    }

    fn read_one(&self, service: Service, seen: &Seen) -> Reading {
        let Row { unit, probe, .. } = service.row();
        let instance = match unit {
            Unit::Compose(name) => self
                .container(name, seen)
                .map(|container| container.instance),
            Unit::Systemd(unit) => seen
                .units
                .get_or_init(|| looked(self.units(), &self.systemctl_error))
                .as_ref()
                .map(|units| units.get(unit).cloned().flatten()),
        };
        let core = || {
            seen.core
                .get_or_init(|| CoreHealth::ask(&self.core.into(), PROBE_WITHIN))
        };
        let answers = match probe {
            Probe::CoreHealth => core().answers,
            Probe::Adapter(name) => core().adapter(name),
            Probe::ContainerHealth(name) => self
                .container(name, seen)
                .map_or(Answer::Unknown, |container| container.healthy),
            Probe::Mqtt if core().reaches_the_broker() => Answer::Yes,
            Probe::Mqtt => probe::mqtt(&self.mqtt.into(), PROBE_WITHIN),
            Probe::Valkey => probe::valkey(&self.valkey.into(), PROBE_WITHIN),
            Probe::Socket { path, request } => SockAddr::unix(self.dir.join(path))
                .map_or(Answer::Unknown, |address| {
                    probe::socket(&address, request, PROBE_WITHIN)
                }),
        };
        match instance {
            Some(instance) => Reading { instance, answers },
            None if answers == Answer::No => Reading {
                instance: None,
                answers: Answer::Unknown,
            },
            None => Reading {
                instance: None,
                answers,
            },
        }
    }
}

#[derive(Default)]
struct Seen {
    containers: OnceLock<Option<HashMap<String, Container>>>,
    units: OnceLock<Option<HashMap<String, Option<String>>>>,
    core: OnceLock<CoreHealth>,
}

fn looked<T>(result: Result<T, String>, logged: &Mutex<Option<String>>) -> Option<T> {
    let mut logged = logged.lock().unwrap_or_else(PoisonError::into_inner);
    match result {
        Ok(seen) => {
            *logged = None;
            Some(seen)
        }
        Err(error) => {
            if logged.as_ref() != Some(&error) {
                eprintln!("restarter: {error}");
                *logged = Some(error);
            }
            None
        }
    }
}

impl Host for ControllerHost {
    fn read(&self, services: &[Service]) -> BTreeMap<Service, Reading> {
        let seen = &Seen::default();
        std::thread::scope(|scope| {
            let reads: Vec<_> = services
                .iter()
                .map(|&service| (service, scope.spawn(move || self.read_one(service, seen))))
                .collect();
            reads
                .into_iter()
                .map(|(service, read)| (service, read.join().expect("a read does not panic")))
                .collect()
        })
    }

    fn restart(&self, service: Service, within: Duration) -> Result<(), String> {
        let command = match service.row().unit {
            Unit::Compose(name) => self.docker(&["compose", "restart", name]),
            Unit::Systemd(unit) => {
                let mut command = Command::new(&self.systemctl);
                command.args(["restart", unit]);
                command
            }
        };
        run_within(command, within).map(|_| ())
    }

    fn unix_time(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_secs())
    }

    fn uptime(&self) -> Duration {
        self.started.elapsed()
    }

    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    use super::ControllerHost;
    use crate::host::{Answer, Host, Reading};
    use crate::service::Service;
    use crate::test_dir::TestDir;

    const HEALTH: &str =
        "HTTP/1.1 200 OK\r\n\r\n{\"mqtt\":true,\"zigbee\":false,\"matter\":true,\"db\":true}";

    struct Controller {
        dir: TestDir,
        host: ControllerHost,
    }

    fn tool(dir: &Path, name: &str, script: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn fixture(name: &str) -> String {
        format!("{}/testdata/{name}", env!("CARGO_MANIFEST_DIR"))
    }

    fn serve(reply: &'static str) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 512]);
                let _ = stream.write_all(reply.as_bytes());
            }
        });
        address
    }

    impl Controller {
        fn new() -> Self {
            let dir = TestDir::new();
            let docker = tool(
                dir.path(),
                "docker",
                &format!(
                    r#"echo "$PWD: docker $*" >>"{0}/asked"
case "$*" in
    "compose ps --all --quiet") echo 1a1a; echo 2b2b ;;
    "inspect --type container 1a1a 2b2b") cat "{1}" ;;
    "compose restart "*) ;;
    *) exit 1 ;;
esac"#,
                    dir.path().display(),
                    fixture("docker-inspect.json")
                ),
            );
            let systemctl = tool(
                dir.path(),
                "systemctl",
                &format!(
                    r#"echo "systemctl $*" >>"{0}/asked"
[ "$1" = show ] && cat "{1}"
exit 0"#,
                    dir.path().display(),
                    fixture("systemctl-show.txt")
                ),
            );
            let host = ControllerHost {
                docker: docker.into(),
                systemctl: systemctl.into(),
                core: serve(HEALTH),
                mqtt: serve("\x20\x02\x00\x05"),
                valkey: ([127, 0, 0, 1], 1).into(),
                ..ControllerHost::new(dir.path())
            };
            Self { dir, host }
        }

        fn listen(&self, socket: &str) {
            let path = self.dir.path().join(socket);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let listener = UnixListener::bind(path).unwrap();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let mut stream = stream.unwrap();
                    let _ = BufReader::new(&stream).read_line(&mut String::new());
                    let _ = stream.write_all(b"{\"ok\":true}\n");
                }
            });
        }

        fn asked(&self) -> Vec<String> {
            std::fs::read_to_string(self.dir.path().join("asked"))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    fn reading(instance: Option<&str>, answers: Answer) -> Reading {
        Reading {
            instance: instance.map(str::to_string),
            answers,
        }
    }

    #[test]
    fn reads_every_service_from_what_the_host_says() {
        let controller = Controller::new();
        controller.listen("run/updater.sock");
        let zigbee = Some("2026-12-28T09:14:03.51820733Z");
        let postgresql = Some("2026-12-20T18:02:11.904417305Z");

        let readings = controller.host.read(&Service::ALL);

        assert_eq!(
            readings.into_iter().collect::<Vec<_>>(),
            [
                (Service::Core, reading(None, Answer::Yes)),
                (Service::Postgresql, reading(postgresql, Answer::Yes)),
                (Service::MqttBroker, reading(None, Answer::Yes)),
                (Service::Valkey, reading(None, Answer::No)),
                (Service::Zigbee, reading(zigbee, Answer::No)),
                (Service::Matter, reading(None, Answer::Yes)),
                (Service::Updater, reading(Some("18446712/912"), Answer::Yes)),
                (Service::LogReader, reading(None, Answer::No)),
                (Service::Archiver, reading(None, Answer::No)),
            ]
        );
        assert_eq!(controller.asked().len(), 3, "{:?}", controller.asked());
    }

    #[test]
    fn the_broker_is_only_asked_when_core_does_not_reach_it() {
        let mut controller = Controller::new();
        controller.host.mqtt = ([127, 0, 0, 1], 1).into();
        let broker =
            |host: &ControllerHost| host.read(&[Service::MqttBroker])[&Service::MqttBroker].answers;
        assert_eq!(broker(&controller.host), Answer::Yes);

        controller.host.core = serve("HTTP/1.1 200 OK\r\n\r\n{\"mqtt\":false}");
        assert_eq!(broker(&controller.host), Answer::No);

        controller.host.core = ([127, 0, 0, 1], 1).into();
        controller.host.mqtt = serve("\x20\x02\x00\x05");
        assert_eq!(broker(&controller.host), Answer::Yes);
    }

    #[test]
    fn a_host_that_cannot_say_whether_a_service_runs_leaves_it_unknown() {
        let mut controller = Controller::new();
        controller.host.docker = "/nonexistent/docker".into();
        controller.host.systemctl = "/nonexistent/systemctl".into();

        let readings = controller.host.read(&[
            Service::Postgresql,
            Service::MqttBroker,
            Service::Valkey,
            Service::Archiver,
        ]);

        assert_eq!(
            readings.into_values().collect::<Vec<_>>(),
            [
                reading(None, Answer::Unknown),
                reading(None, Answer::Yes),
                reading(None, Answer::Unknown),
                reading(None, Answer::Unknown),
            ]
        );
    }

    #[test]
    fn restarts_a_container_with_compose_and_a_daemon_with_systemd() {
        let controller = Controller::new();
        let within = Duration::from_secs(10);

        controller.host.restart(Service::Zigbee, within).unwrap();
        controller.host.restart(Service::LogReader, within).unwrap();

        let dir = std::fs::canonicalize(controller.dir.path()).unwrap();
        assert_eq!(
            controller.asked(),
            [
                format!("{}: docker compose restart zigbee2mqtt", dir.display()),
                "systemctl restart nemu-logs.service".to_string(),
            ]
        );
    }

    #[test]
    fn a_daemon_that_stopped_accepting_does_not_answer() {
        let controller = Controller::new();
        let path = controller.dir.path().join("run/archiver.sock");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let hung =
            socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None).unwrap();
        hung.bind(&socket2::SockAddr::unix(&path).unwrap()).unwrap();
        hung.listen(1).unwrap();
        let waiting: Vec<_> = (0..8)
            .map(|_| {
                let client =
                    socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)
                        .unwrap();
                client.set_nonblocking(true).unwrap();
                let _ = client.connect(&socket2::SockAddr::unix(&path).unwrap());
                client
            })
            .collect();

        let started = std::time::Instant::now();
        let readings = controller.host.read(&[Service::Archiver]);

        assert_eq!(readings[&Service::Archiver].answers, Answer::No);
        assert!(started.elapsed() < Duration::from_secs(8));
        drop(waiting);
    }
}
