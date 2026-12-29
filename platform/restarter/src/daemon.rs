use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

pub const SOCKET_PATH: &str = "run/restarter.sock";
const CLIENT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Ping {},
}

pub fn serve(listener: UnixListener) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        std::thread::spawn(move || {
            if let Err(error) = handle(stream) {
                eprintln!("restarter: connection ended: {error}");
            }
        });
    }
}

fn handle(mut stream: UnixStream) -> io::Result<()> {
    stream.set_read_timeout(Some(CLIENT_TIMEOUT))?;
    stream.set_write_timeout(Some(CLIENT_TIMEOUT))?;
    let mut line = String::new();
    BufReader::new(&stream).read_line(&mut line)?;
    let answer = match serde_json::from_str(&line) {
        Ok(Request::Ping {}) => json!({ "ok": true }),
        Err(error) => failure("badRequest", &error.to_string()),
    };
    stream.write_all(format!("{answer}\n").as_bytes())
}

fn failure(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    use serde_json::{Value, json};

    use super::{SOCKET_PATH, serve};

    struct Daemon(PathBuf);

    impl Daemon {
        fn start() -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let dir = PathBuf::from(format!(
                "/tmp/nemu-restarter-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let listener =
                updater::bind_control_socket(&dir.join(SOCKET_PATH), updater::DEFAULT_CLIENT_UID)
                    .unwrap();
            std::thread::spawn(move || serve(listener));
            Self(dir)
        }

        fn ask(&self, request: &str) -> Value {
            let mut stream = UnixStream::connect(self.0.join(SOCKET_PATH)).unwrap();
            stream.write_all(format!("{request}\n").as_bytes()).unwrap();
            let mut answer = String::new();
            BufReader::new(stream).read_line(&mut answer).unwrap();
            serde_json::from_str(&answer).unwrap_or(Value::Null)
        }
    }

    impl Drop for Daemon {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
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
            r#"{"op":"restart","container":"postgres"}"#,
            r#"{"op":"ping","unit":"docker.service"}"#,
        ] {
            let answer = daemon.ask(request);
            assert_eq!(answer["ok"], false, "{request}");
            assert_eq!(answer["error"]["code"], "badRequest", "{request}");
        }
        assert_eq!(daemon.ask(r#"{"op":"ping"}"#), json!({ "ok": true }));
    }

    #[test]
    fn a_client_that_sends_nothing_does_not_hold_up_the_next_one() {
        let daemon = Daemon::start();
        let _silent = UnixStream::connect(daemon.0.join(SOCKET_PATH)).unwrap();

        assert_eq!(daemon.ask(r#"{"op":"ping"}"#), json!({ "ok": true }));
    }
}
