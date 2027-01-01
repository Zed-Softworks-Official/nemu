use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::os_update::{self, OsUpdateStep};
use crate::update::{self, StepProgress, UpdateKind, UpdateStep};

pub const LAN_STATUS_PORT: u16 = 6369;

pub fn spawn(controller_dir: &Path) {
    let listener = match TcpListener::bind(("0.0.0.0", LAN_STATUS_PORT)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("updater: could not bind port {LAN_STATUS_PORT}: {error}");
            return;
        }
    };
    eprintln!("updater: serving Update status on port {LAN_STATUS_PORT}");
    let controller_dir = controller_dir.to_path_buf();
    std::thread::spawn(move || serve(listener, controller_dir));
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub deadline: Duration,
    pub connections: usize,
}

const LIMITS: Limits = Limits {
    deadline: Duration::from_secs(10),
    connections: 16,
};

pub fn serve(listener: TcpListener, controller_dir: PathBuf) {
    serve_with(listener, controller_dir, LIMITS);
}

pub fn serve_with(listener: TcpListener, controller_dir: PathBuf, limits: Limits) {
    let controller_dir = Arc::new(controller_dir);
    let open = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let Some(slot) = Slot::take(&open, limits.connections) else {
            continue;
        };
        let controller_dir = Arc::clone(&controller_dir);
        std::thread::spawn(move || {
            let _slot = slot;
            let stream = Deadline {
                stream,
                until: Instant::now() + limits.deadline,
            };
            answer(stream, &controller_dir);
        });
    }
}

struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(open: &Arc<AtomicUsize>, limit: usize) -> Option<Self> {
        let slot = Self(Arc::clone(open));
        (open.fetch_add(1, Ordering::SeqCst) < limit).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Deadline {
    stream: TcpStream,
    until: Instant,
}

impl Deadline {
    fn left(&self) -> std::io::Result<Duration> {
        self.until
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or_else(|| std::io::ErrorKind::TimedOut.into())
    }
}

impl Read for Deadline {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(Some(self.left()?))?;
        self.stream.read(buf)
    }
}

impl Write for Deadline {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.stream.set_write_timeout(Some(self.left()?))?;
        self.stream.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

const MAX_HEAD_BYTES: usize = 8 * 1024;

fn answer(mut stream: Deadline, controller_dir: &Path) {
    let Some(head) = read_head(&mut stream) else {
        return;
    };
    let _ = stream.write_all(&respond(&head, controller_dir));
    let _ = stream.flush();
}

fn read_head(stream: &mut impl Read) -> Option<String> {
    let mut head = Vec::new();
    let mut chunk = [0u8; 1024];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        if head.len() > MAX_HEAD_BYTES {
            return None;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        head.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(head).ok()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanStatus {
    pub updating: bool,
    pub kind: Option<UpdateKind>,
    pub step: Option<UpdateStep>,
    pub step_progress: Option<StepProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_update: Option<LanOsUpdate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanOsUpdate {
    pub step: LanOsUpdateStep,
    pub step_progress: StepProgress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LanOsUpdateStep {
    Downloading,
    Writing,
    StoppingServices,
    Restarting,
    CheckingHealth,
    FallingBack,
}

pub fn lan_status(controller_dir: &Path) -> LanStatus {
    let update = update::current_in_maintenance(controller_dir);
    LanStatus {
        updating: update.is_some(),
        kind: update.as_ref().map(|update| update.kind),
        step: update.as_ref().map(|update| update.step),
        step_progress: update
            .map(|update| progress_without_data_size(update.step, update.step_progress)),
        os_update: lan_os_update(controller_dir),
    }
}

fn lan_os_update(controller_dir: &Path) -> Option<LanOsUpdate> {
    let update = os_update::record(controller_dir)?;
    let step = match update.step {
        OsUpdateStep::ReadyToRestart { .. } => return None,
        OsUpdateStep::Downloading => LanOsUpdateStep::Downloading,
        OsUpdateStep::Writing => LanOsUpdateStep::Writing,
        OsUpdateStep::StoppingServices(_) => LanOsUpdateStep::StoppingServices,
        OsUpdateStep::Restarting { .. } => LanOsUpdateStep::Restarting,
        OsUpdateStep::CheckingHealth(_) => LanOsUpdateStep::CheckingHealth,
        OsUpdateStep::FallingBack { .. } => LanOsUpdateStep::FallingBack,
    };
    let step_progress = match step {
        LanOsUpdateStep::Downloading => percentage(update.step_progress),
        _ => update.step_progress,
    };
    Some(LanOsUpdate {
        step,
        step_progress,
    })
}

fn percentage(progress: StepProgress) -> StepProgress {
    StepProgress {
        done: progress.done.saturating_mul(100) / progress.total.max(1),
        total: 100,
    }
}

fn progress_without_data_size(step: UpdateStep, progress: StepProgress) -> StepProgress {
    match step {
        UpdateStep::Preparing | UpdateStep::RollingBack if progress.total > 0 => {
            percentage(progress)
        }
        _ => progress,
    }
}

pub fn respond(request_head: &str, controller_dir: &Path) -> Vec<u8> {
    let mut request_line = request_head.lines().next().unwrap_or_default().split(' ');
    let (Some(method), Some(path)) = (request_line.next(), request_line.next()) else {
        return reply("400 Bad Request", &[], b"");
    };
    if path != "/" {
        return reply("404 Not Found", &[], b"");
    }
    if method != "GET" {
        return reply("405 Method Not Allowed", &[("Allow", "GET")], b"");
    }
    let body = serde_json::to_vec(&lan_status(controller_dir)).unwrap_or_default();
    reply(
        "200 OK",
        &[
            ("Content-Type", "application/json"),
            ("Cache-Control", "no-store"),
        ],
        &body,
    )
}

fn reply(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut bytes = format!("HTTP/1.1 {status}\r\n").into_bytes();
    for (name, value) in headers {
        bytes.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    bytes.extend_from_slice(
        format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .as_bytes(),
    );
    bytes.extend_from_slice(body);
    bytes
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::{Arc, Mutex};

    use serde_json::Value;

    use super::*;
    use crate::daemon::handle_line;
    use crate::test_support::*;

    struct Answer {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl Answer {
        fn parse(bytes: &[u8]) -> Self {
            let split = bytes
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
                .expect("a complete head");
            let head = std::str::from_utf8(&bytes[..split]).unwrap();
            let mut lines = head.split("\r\n");
            let status = lines.next().unwrap().split(' ').nth(1).unwrap();
            let headers = lines
                .map(|line| {
                    let (name, value) = line.split_once(':').unwrap();
                    (name.trim().to_ascii_lowercase(), value.trim().to_string())
                })
                .collect();
            Self {
                status: status.parse().unwrap(),
                headers,
                body: bytes[split + 4..].to_vec(),
            }
        }

        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        }

        fn json(&self) -> Value {
            serde_json::from_slice(&self.body).unwrap()
        }
    }

    fn get(home: &Path) -> Answer {
        Answer::parse(&respond(
            "GET / HTTP/1.1\r\nHost: nemu.local:6369\r\n",
            home,
        ))
    }

    fn keys(body: &Value) -> BTreeSet<String> {
        body.as_object().unwrap().keys().cloned().collect()
    }

    fn expected_keys() -> BTreeSet<String> {
        ["updating", "kind", "step", "stepProgress"]
            .map(String::from)
            .into()
    }

    #[test]
    fn with_no_update_running_the_body_says_so_and_nothing_else() {
        let home = TempHome::new();
        seed_home(home.path());

        let answer = get(home.path());

        assert_eq!(answer.status, 200);
        assert_eq!(answer.header("content-type"), Some("application/json"));
        assert_eq!(
            answer.json(),
            serde_json::json!({
                "updating": false, "kind": null, "step": null, "stepProgress": null
            })
        );
    }

    #[test]
    fn during_an_os_update_the_body_is_the_one_clients_read() {
        let home = TempHome::new();
        seed_home(home.path());
        let bodies: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/os-update/lan-status.json"
        )))
        .unwrap();
        for (step, body) in bodies.as_object().unwrap() {
            let record = serde_json::json!({
                "targetOsVersion": "0.4.0",
                "targetBuild": "build-of-0.4.0",
                "previousOsVersion": "0.3.0",
                "startedAt": 1_767_225_600,
                "step": step,
                "slot": "b",
                "bootId": "boot",
                "healthyBefore": ["core"],
                "reason": { "kind": "unhealthy", "service": "zigbee" },
                "stepStartedAt": 1_767_225_660,
                "stepProgress": { "done": 12, "total": 60 },
            });
            os_update::clear(home.path()).unwrap();
            if step != "idle" {
                let update = serde_json::from_value(record).unwrap();
                os_update::write_record(home.path(), &update).unwrap();
            }

            assert_eq!(&get(home.path()).json(), body, "{step}");
        }
    }

    fn every_service_changes() -> FakeHost {
        let services = pinned_services(9)
            .into_iter()
            .enumerate()
            .map(|(index, mut service)| {
                service.digest = digest(0x40 + index as u8);
                service
            })
            .collect();
        host_for(signed_with(
            &release_manifest(services, false),
            &release_signing_key(),
        ))
    }

    fn install_then_roll_back() -> Vec<(Value, Value)> {
        let home = TempHome::new();
        seed_home(home.path());
        let world = Arc::new(World::new(home.path()));
        *world.services.lock().unwrap() = running_like_release(3);
        let mut core_down = healthy();
        core_down.postgres_ok = false;
        *world.during.lock().unwrap() = vec![(0, core_down), (700, healthy())];
        let seen = Arc::new(Mutex::new(Vec::new()));
        let reader = FakeDaemon::reader(home.path());
        let dir = home.path().to_path_buf();
        let record = Arc::clone(&seen);
        *world.observer.lock().unwrap() = Some(Box::new(move || {
            let local = handle_line(r#"{"op":"localStatus"}"#, &reader);
            let local = serde_json::to_value(local).unwrap()["status"]["update"].clone();
            record.lock().unwrap().push((local, get(&dir).json()));
        }));
        let daemon = FakeDaemon::new(home.path(), Arc::clone(&world), every_service_changes());

        handle_line(r#"{"op":"install"}"#, &daemon);

        seen.lock().unwrap().clone()
    }

    #[test]
    fn during_an_update_the_body_reports_the_step_and_progress_local_status_does() {
        let pairs = install_then_roll_back();

        let steps: BTreeSet<String> = pairs
            .iter()
            .filter_map(|(_, body)| body["step"].as_str().map(String::from))
            .collect();
        assert_eq!(
            steps,
            ["preparing", "installing", "checkingHealth", "rollingBack"]
                .map(String::from)
                .into()
        );
        for (update, body) in &pairs {
            assert_eq!(keys(body), expected_keys());
            assert_eq!(body["updating"], !update.is_null());
            assert_eq!(body["kind"], update["kind"]);
            assert_eq!(body["step"], update["step"]);
            if !matches!(update["step"].as_str(), Some("preparing" | "rollingBack")) {
                assert_eq!(body["stepProgress"], update["stepProgress"]);
            }
        }
    }

    #[test]
    fn copying_steps_report_a_percentage_not_the_home_data_size() {
        let pairs = install_then_roll_back();

        let copying: Vec<&(Value, Value)> = pairs
            .iter()
            .filter(|(update, _)| {
                matches!(update["step"].as_str(), Some("preparing" | "rollingBack"))
            })
            .filter(|(update, _)| update["stepProgress"]["total"].as_u64() > Some(100))
            .collect();
        assert!(!copying.is_empty());
        for (update, body) in copying {
            let done = update["stepProgress"]["done"].as_u64().unwrap();
            let total = update["stepProgress"]["total"].as_u64().unwrap();
            assert_eq!(
                body["stepProgress"],
                serde_json::json!({ "done": done * 100 / total, "total": 100 })
            );
        }
    }

    #[test]
    fn the_body_never_carries_a_platform_version_or_reason() {
        let pairs = install_then_roll_back();

        assert!(pairs.iter().any(|(update, _)| update["reason"].is_string()));
        for (_, body) in &pairs {
            let text = body.to_string();
            for secret in ["0.4.9", "0.4.10", "healthCheckFailed", "reason", "Version"] {
                assert!(!text.contains(secret), "{secret} in {text}");
            }
        }
    }

    #[test]
    fn only_get_of_the_root_is_answered() {
        let home = TempHome::new();
        seed_home(home.path());

        for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
            let head = format!("{method} / HTTP/1.1\r\nHost: 192.168.1.20:6369\r\n");
            let answer = Answer::parse(&respond(&head, home.path()));
            assert_eq!(answer.status, 405, "{method}");
            assert_eq!(answer.header("allow"), Some("GET"));
            assert!(answer.body.is_empty());
        }
        let other_path = respond("GET /api/updates HTTP/1.1\r\n", home.path());
        assert_eq!(Answer::parse(&other_path).status, 404);
        assert_eq!(Answer::parse(&respond("garbage", home.path())).status, 400);
    }

    #[test]
    fn no_origin_gets_cors_or_private_network_headers() {
        let home = TempHome::new();
        seed_home(home.path());

        for head in [
            "GET / HTTP/1.1\r\nOrigin: https://app.nemu.sh\r\n",
            "OPTIONS / HTTP/1.1\r\nOrigin: https://app.nemu.sh\r\n\
             Access-Control-Request-Method: GET\r\n\
             Access-Control-Request-Private-Network: true\r\n",
        ] {
            let answer = Answer::parse(&respond(head, home.path()));
            assert!(
                answer
                    .headers
                    .iter()
                    .all(|(name, _)| !name.starts_with("access-control-")),
                "{head}"
            );
        }
    }

    mod over_http {
        use std::io::{Read, Write};
        use std::net::{SocketAddr, TcpListener, TcpStream};

        use super::super::*;
        use super::{Answer, expected_keys, keys};
        use crate::test_support::*;

        const GET: &str = "GET / HTTP/1.1\r\nHost: 192.168.1.20:6369\r\n\r\n";

        fn start_limited(home: &Path, limits: Limits) -> SocketAddr {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let dir = home.to_path_buf();
            std::thread::spawn(move || serve_with(listener, dir, limits));
            addr
        }

        fn start(home: &Path) -> SocketAddr {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let dir = home.to_path_buf();
            std::thread::spawn(move || serve(listener, dir));
            addr
        }

        fn fetch(addr: SocketAddr, request: &str) -> std::io::Result<Answer> {
            let mut socket = TcpStream::connect(addr)?;
            socket.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
            socket.write_all(request.as_bytes())?;
            let mut bytes = Vec::new();
            socket.read_to_end(&mut bytes)?;
            if bytes.is_empty() {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            Ok(Answer::parse(&bytes))
        }

        fn closed_within(socket: &mut TcpStream, within: std::time::Duration) -> bool {
            socket.set_read_timeout(Some(within)).unwrap();
            let started = std::time::Instant::now();
            let mut byte = [0u8; 1];
            loop {
                match socket.read(&mut byte) {
                    Ok(0) => return started.elapsed() < within,
                    Ok(_) => continue,
                    Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => {
                        return started.elapsed() < within;
                    }
                    Err(_) => return false,
                }
            }
        }

        #[test]
        fn it_serves_exactly_the_status_body_over_plain_http() {
            let home = TempHome::new();
            seed_home(home.path());
            let addr = start(home.path());

            let answer = fetch(addr, GET).unwrap();

            assert_eq!(answer.status, 200);
            assert_eq!(answer.header("content-type"), Some("application/json"));
            assert_eq!(keys(&answer.json()), expected_keys());
            assert_eq!(
                answer.json(),
                serde_json::json!({
                    "updating": false, "kind": null, "step": null, "stepProgress": null
                })
            );
            let post = fetch(addr, "POST / HTTP/1.1\r\n\r\n").unwrap();
            assert_eq!(post.status, 405);
        }

        #[test]
        fn a_request_dripped_slowly_is_cut_off_at_the_deadline() {
            let home = TempHome::new();
            seed_home(home.path());
            let addr = start_limited(
                home.path(),
                Limits {
                    deadline: std::time::Duration::from_millis(300),
                    connections: 4,
                },
            );
            let mut socket = TcpStream::connect(addr).unwrap();
            let mut writer = socket.try_clone().unwrap();
            std::thread::spawn(move || {
                for byte in GET.bytes() {
                    if writer.write_all(&[byte]).is_err() {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            });

            assert!(closed_within(
                &mut socket,
                std::time::Duration::from_secs(2)
            ));
        }

        #[test]
        fn connections_past_the_limit_are_closed_until_one_ends() {
            let home = TempHome::new();
            seed_home(home.path());
            let addr = start_limited(
                home.path(),
                Limits {
                    deadline: std::time::Duration::from_secs(5),
                    connections: 2,
                },
            );
            let held: Vec<TcpStream> = (0..2).map(|_| TcpStream::connect(addr).unwrap()).collect();
            std::thread::sleep(std::time::Duration::from_millis(100));

            let mut refused = TcpStream::connect(addr).unwrap();
            assert!(closed_within(
                &mut refused,
                std::time::Duration::from_secs(1)
            ));

            drop(held);
            let answered = (0..50).any(|_| {
                std::thread::sleep(std::time::Duration::from_millis(40));
                fetch(addr, GET).is_ok_and(|answer| answer.status == 200)
            });
            assert!(answered);
        }
    }
}
