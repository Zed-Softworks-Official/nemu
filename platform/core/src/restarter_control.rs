use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use nemu_home::restarter_control::RestarterControl;
use serde_json::{Value, json};

pub const DEFAULT_RESTARTER_SOCKET: &str = "/run/nemu-updater/restarter.sock";
const PING_TIMEOUT: Duration = Duration::from_secs(2);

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

impl RestarterControl for SocketRestarter {
    fn answers(&self) -> bool {
        self.ask(&json!({ "op": "ping" }), PING_TIMEOUT)
            .is_ok_and(|answer| answer["ok"] == true)
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;
    use std::thread::JoinHandle;

    use nemu_home::restarter_control::RestarterControl;
    use serde_json::{Value, json};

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
}
