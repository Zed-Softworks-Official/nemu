//! Update status on the LAN (ADR-0043).
//!
//! While Core is paused or recreated it can't answer, so the Updater serves
//! one unauthenticated, read-only HTTPS GET on its own port: whether an
//! Update is running, its kind, its step and the step's progress. Nothing
//! else leaves: no Platform version, no reason, no Home data, and nothing
//! reaches the control socket.
//!
//! It serves Core's LAN certificate. Core copies the chain and key into a
//! directory under `run/` that the Updater gives to Core's user; the file is
//! read on every connection, so a renewal is picked up, and while it is
//! missing the endpoint completes no handshake.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde::Serialize;

use crate::daemon::chown;

use crate::update::{self, StepProgress, UpdateKind, UpdateStep};

pub const LAN_STATUS_PORT: u16 = 6369;
/// Core's copy of its LAN certificate chain and key, relative to the
/// Controller directory. Core sees `run/` as `/run/nemu-updater`.
pub const LAN_TLS_FILE: &str = "run/lan-tls/lan-tls.pem";

/// Starts the endpoint on its own thread. An Updater that can't bind the
/// port keeps running without it: the control socket matters more.
pub fn spawn(controller_dir: &Path, client_uid: u32) {
    if let Err(error) = prepare_tls_dir(controller_dir, client_uid) {
        eprintln!("updater: could not prepare the LAN certificate directory: {error}");
    }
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

/// Serves requests until the process exits, one thread per connection.
pub fn serve(listener: TcpListener, controller_dir: PathBuf) {
    let certificate = Arc::new(CertificateFile::new(controller_dir.join(LAN_TLS_FILE)));
    let controller_dir = Arc::new(controller_dir);
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let certificate = Arc::clone(&certificate);
        let controller_dir = Arc::clone(&controller_dir);
        std::thread::spawn(move || {
            if let Some(config) = certificate.current() {
                answer(stream, config, &controller_dir);
            }
        });
    }
}

/// Makes the directory Core writes its certificate file into. `run/` belongs
/// to root, so the Updater hands this one to Core's user, private to it.
pub fn prepare_tls_dir(controller_dir: &Path, client_uid: u32) -> std::io::Result<()> {
    let path = controller_dir.join(LAN_TLS_FILE);
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    chown(dir, client_uid)
}

/// Core's certificate file, parsed again only when its bytes change.
struct CertificateFile {
    path: PathBuf,
    loaded: Mutex<Option<(Vec<u8>, Arc<ServerConfig>)>>,
}

impl CertificateFile {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            loaded: Mutex::new(None),
        }
    }

    fn current(&self) -> Option<Arc<ServerConfig>> {
        let bytes = std::fs::read(&self.path).ok()?;
        let mut loaded = self
            .loaded
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((seen, config)) = loaded.as_ref()
            && *seen == bytes
        {
            return Some(Arc::clone(config));
        }
        let config = match server_config(&bytes) {
            Ok(config) => Arc::new(config),
            Err(error) => {
                eprintln!("updater: LAN status certificate unusable: {error}");
                *loaded = None;
                return None;
            }
        };
        *loaded = Some((bytes, Arc::clone(&config)));
        Some(config)
    }
}

fn server_config(pem: &[u8]) -> Result<ServerConfig, String> {
    let certs = rustls_pemfile::certs(&mut &pem[..])
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    if certs.is_empty() {
        return Err("no certificate".to_string());
    }
    let key = rustls_pemfile::private_key(&mut &pem[..])
        .map_err(|error| error.to_string())?
        .ok_or("no private key")?;
    let mut config =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|error| error.to_string())?
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .map_err(|error| error.to_string())?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD_BYTES: usize = 8 * 1024;

fn answer(stream: TcpStream, config: Arc<ServerConfig>, controller_dir: &Path) {
    let _ = stream.set_read_timeout(Some(REQUEST_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQUEST_TIMEOUT));
    let Ok(connection) = ServerConnection::new(config) else {
        return;
    };
    let mut tls = StreamOwned::new(connection, stream);
    let Some(head) = read_head(&mut tls) else {
        return;
    };
    let _ = tls.write_all(&respond(&head, controller_dir));
    tls.conn.send_close_notify();
    let _ = tls.flush();
}

/// Reads up to the blank line that ends the request head. A body, which no
/// answered request has, is never read.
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

/// The 6369 body. Its keys are the whole contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanStatus {
    pub updating: bool,
    pub kind: Option<UpdateKind>,
    pub step: Option<UpdateStep>,
    pub step_progress: Option<StepProgress>,
}

pub fn lan_status(controller_dir: &Path) -> LanStatus {
    let update = update::current(controller_dir);
    LanStatus {
        updating: update.is_some(),
        kind: update.as_ref().map(|update| update.kind),
        step: update.as_ref().map(|update| update.step),
        step_progress: update.map(|update| update.step_progress),
    }
}

/// The response to one request head, as raw HTTP/1.1 bytes.
pub fn respond(request_head: &str, controller_dir: &Path) -> Vec<u8> {
    let mut lines = request_head.lines();
    let mut request_line = lines.next().unwrap_or_default().split(' ');
    let (Some(method), Some(path)) = (request_line.next(), request_line.next()) else {
        return reply("400 Bad Request", &[], b"");
    };
    let origin = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("origin"))
        .map(|(_, value)| value.trim())
        .filter(|origin| allowed_origin(origin));
    let mut headers: Vec<(&str, String)> = Vec::new();
    if let Some(origin) = origin {
        headers.push(("Access-Control-Allow-Origin", origin.to_string()));
        headers.push(("Access-Control-Allow-Credentials", "true".to_string()));
    }
    headers.push((
        "Vary",
        "origin, access-control-request-method, access-control-request-headers".to_string(),
    ));
    if path != "/" {
        return reply("404 Not Found", &headers, b"");
    }
    match method {
        "GET" => {
            let body = serde_json::to_vec(&lan_status(controller_dir)).unwrap_or_default();
            headers.push(("Content-Type", "application/json".to_string()));
            headers.push(("Cache-Control", "no-store".to_string()));
            reply("200 OK", &headers, &body)
        }
        "OPTIONS" => {
            if origin.is_some() {
                headers.push(("Access-Control-Allow-Methods", ALLOWED_METHODS.to_string()));
                headers.push((
                    "Access-Control-Allow-Headers",
                    "accept, authorization, content-type".to_string(),
                ));
                headers.push(("Access-Control-Allow-Private-Network", "true".to_string()));
            }
            reply("204 No Content", &headers, b"")
        }
        _ => {
            headers.push(("Allow", ALLOWED_METHODS.to_string()));
            reply("405 Method Not Allowed", &headers, b"")
        }
    }
}

const ALLOWED_METHODS: &str = "GET, OPTIONS";

/// The origins Core's LAN API allows (`nemu_api::router::cors_layer`).
fn allowed_origin(origin: &str) -> bool {
    [
        "http://localhost:",
        "http://127.0.0.1:",
        "http://nemu.local:",
        "https://localhost:",
        "https://127.0.0.1:",
        "https://nemu.local:",
    ]
    .iter()
    .any(|prefix| origin.starts_with(prefix))
        || [
            "https://app.nemu.sh",
            "https://dashboard.nemu.sh",
            "https://nemu.sh",
        ]
        .contains(&origin)
}

fn reply(status: &str, headers: &[(&str, String)], body: &[u8]) -> Vec<u8> {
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

    /// A Release that changes every service's image.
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

    /// Runs an install whose health gate fails, so it also rolls back, and
    /// returns each (`localStatus` update, 6369 body) pair seen meanwhile.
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
            assert_eq!(body["stepProgress"], update["stepProgress"]);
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
    fn only_get_is_answered() {
        let home = TempHome::new();
        seed_home(home.path());

        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            let head = format!("{method} / HTTP/1.1\r\nHost: nemu.local:6369\r\n");
            let answer = Answer::parse(&respond(&head, home.path()));
            assert_eq!(answer.status, 405, "{method}");
            assert_eq!(answer.header("allow"), Some("GET, OPTIONS"));
            assert!(answer.body.is_empty());
        }
        let other_path = respond("GET /api/updates HTTP/1.1\r\n", home.path());
        assert_eq!(Answer::parse(&other_path).status, 404);
        assert_eq!(Answer::parse(&respond("garbage", home.path())).status, 400);
    }

    #[test]
    fn the_dashboard_may_read_it_across_origins_and_from_the_public_internet() {
        let home = TempHome::new();
        seed_home(home.path());
        let preflight = "OPTIONS / HTTP/1.1\r\n\
            Origin: https://app.nemu.sh\r\n\
            Access-Control-Request-Method: GET\r\n\
            Access-Control-Request-Private-Network: true\r\n";

        let answer = Answer::parse(&respond(preflight, home.path()));

        assert_eq!(answer.status, 204);
        assert_eq!(
            answer.header("access-control-allow-origin"),
            Some("https://app.nemu.sh")
        );
        assert_eq!(
            answer.header("access-control-allow-credentials"),
            Some("true")
        );
        assert_eq!(
            answer.header("access-control-allow-methods"),
            Some("GET, OPTIONS")
        );
        assert_eq!(
            answer.header("access-control-allow-headers"),
            Some("accept, authorization, content-type")
        );
        assert_eq!(
            answer.header("access-control-allow-private-network"),
            Some("true")
        );
        assert!(answer.header("vary").unwrap().contains("origin"));

        let read = Answer::parse(&respond(
            "GET / HTTP/1.1\r\norigin: http://nemu.local:5173\r\n",
            home.path(),
        ));
        assert_eq!(read.status, 200);
        assert_eq!(
            read.header("access-control-allow-origin"),
            Some("http://nemu.local:5173")
        );
        assert_eq!(
            read.header("access-control-allow-credentials"),
            Some("true")
        );
    }

    #[test]
    fn another_origin_gets_no_cors_headers() {
        let home = TempHome::new();
        seed_home(home.path());

        for head in [
            "OPTIONS / HTTP/1.1\r\nOrigin: https://evil.example\r\n\
             Access-Control-Request-Private-Network: true\r\n",
            "GET / HTTP/1.1\r\nOrigin: https://app.nemu.sh.evil.example\r\n",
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

    mod over_tls {
        use std::io::{Read, Write};
        use std::net::{SocketAddr, TcpListener, TcpStream};
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;

        use rustls::pki_types::{CertificateDer, ServerName};

        use super::super::*;
        use super::Answer;
        use crate::test_support::*;

        struct Certificate {
            der: CertificateDer<'static>,
            file: String,
        }

        fn certificate() -> Certificate {
            let key = rcgen::KeyPair::generate().unwrap();
            let cert = rcgen::CertificateParams::new(vec!["nemu.local".to_string()])
                .unwrap()
                .self_signed(&key)
                .unwrap();
            Certificate {
                der: cert.der().clone(),
                file: format!("{}{}", cert.pem(), key.serialize_pem()),
            }
        }

        fn place(home: &Path, certificate: &Certificate) {
            let path = home.join(LAN_TLS_FILE);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, &certificate.file).unwrap();
        }

        fn start(home: &Path) -> SocketAddr {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let dir = home.to_path_buf();
            std::thread::spawn(move || serve(listener, dir));
            addr
        }

        fn fetch(addr: SocketAddr, trusted: &Certificate, head: &str) -> std::io::Result<Answer> {
            let mut roots = rustls::RootCertStore::empty();
            roots.add(trusted.der.clone()).unwrap();
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
            let name = ServerName::try_from("nemu.local").unwrap();
            let connection = rustls::ClientConnection::new(Arc::new(config), name).unwrap();
            let socket = TcpStream::connect(addr)?;
            socket.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
            let mut stream = rustls::StreamOwned::new(connection, socket);
            stream.write_all(format!("{head}\r\n").as_bytes())?;
            let mut bytes = Vec::new();
            match stream.read_to_end(&mut bytes) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {}
                Err(error) => return Err(error),
            }
            if bytes.is_empty() {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            Ok(Answer::parse(&bytes))
        }

        const GET: &str = "GET / HTTP/1.1\r\nHost: nemu.local:6369\r\n";

        #[test]
        fn it_serves_the_body_over_https_with_cores_certificate() {
            let home = TempHome::new();
            seed_home(home.path());
            let certificate = certificate();
            place(home.path(), &certificate);
            let addr = start(home.path());

            let answer = fetch(addr, &certificate, GET).unwrap();

            assert_eq!(answer.status, 200);
            assert_eq!(answer.json()["updating"], false);
            let post = fetch(addr, &certificate, "POST / HTTP/1.1\r\n").unwrap();
            assert_eq!(post.status, 405);
        }

        #[test]
        fn without_the_certificate_file_it_serves_nothing() {
            let home = TempHome::new();
            seed_home(home.path());
            let certificate = certificate();
            let addr = start(home.path());

            assert!(fetch(addr, &certificate, GET).is_err());

            place(home.path(), &certificate);
            assert_eq!(fetch(addr, &certificate, GET).unwrap().status, 200);
            std::fs::remove_file(home.path().join(LAN_TLS_FILE)).unwrap();
            assert!(fetch(addr, &certificate, GET).is_err());
        }

        #[test]
        fn a_replaced_certificate_is_served_from_the_next_connection() {
            let home = TempHome::new();
            seed_home(home.path());
            let first = certificate();
            let renewed = certificate();
            place(home.path(), &first);
            let addr = start(home.path());
            assert_eq!(fetch(addr, &first, GET).unwrap().status, 200);

            place(home.path(), &renewed);

            assert!(fetch(addr, &first, GET).is_err());
            assert_eq!(fetch(addr, &renewed, GET).unwrap().status, 200);
        }

        #[test]
        fn an_unreadable_certificate_file_serves_nothing() {
            let home = TempHome::new();
            seed_home(home.path());
            let certificate = certificate();
            place(
                home.path(),
                &Certificate {
                    der: certificate.der.clone(),
                    file: "not a certificate".to_string(),
                },
            );
            let addr = start(home.path());

            assert!(fetch(addr, &certificate, GET).is_err());
        }

        #[test]
        fn cores_directory_is_private_to_it() {
            let home = TempHome::new();

            prepare_tls_dir(home.path(), DEFAULT_TEST_UID).unwrap();

            let dir = home.path().join(LAN_TLS_FILE);
            let dir = dir.parent().unwrap();
            let mode = std::fs::metadata(dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            // Running it again on a later start is harmless.
            prepare_tls_dir(home.path(), DEFAULT_TEST_UID).unwrap();
        }

        const DEFAULT_TEST_UID: u32 = 10001;
    }
}
