use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::restarter::{Accepted, Refusal, Restarter, Trigger};
use crate::service::Service;

pub const SOCKET_PATH: &str = "run/restarter.sock";
const CLIENT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Ping {},
    Restart { service: Service },
    Latest {},
}

pub fn serve(listener: UnixListener, restarter: Arc<Restarter>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let restarter = Arc::clone(&restarter);
        std::thread::spawn(move || {
            if let Err(error) = handle(stream, &restarter) {
                eprintln!("restarter: connection ended: {error}");
            }
        });
    }
}

fn handle(mut stream: UnixStream, restarter: &Arc<Restarter>) -> io::Result<()> {
    stream.set_read_timeout(Some(CLIENT_TIMEOUT))?;
    stream.set_write_timeout(Some(CLIENT_TIMEOUT))?;
    let mut line = String::new();
    BufReader::new(&stream).read_line(&mut line)?;
    let answer = match serde_json::from_str(&line) {
        Ok(Request::Ping {}) => json!({ "ok": true }),
        Ok(Request::Restart { service }) => match restarter.restart(service, Trigger::Owner) {
            Ok(accepted) => json!({ "ok": true, "joined": accepted == Accepted::Joined }),
            Err(refusal) => refused(&refusal),
        },
        Ok(Request::Latest {}) => json!({ "ok": true, "services": latest(restarter) }),
        Err(error) => failure("badRequest", &error.to_string()),
    };
    stream.write_all(format!("{answer}\n").as_bytes())
}

fn latest(restarter: &Restarter) -> BTreeMap<Service, Value> {
    restarter
        .records()
        .into_iter()
        .map(|(service, record)| {
            (
                service,
                json!({ "latest": record.latest, "gaveUp": record.gave_up() }),
            )
        })
        .collect()
}

fn refused(refusal: &Refusal) -> Value {
    match refusal {
        Refusal::NotManual => failure("badRequest", "an Owner can't restart this service"),
        Refusal::UpdateRunning => failure("updateRunning", "an Update is running"),
        Refusal::OsUpdateRunning => failure("osUpdateRunning", "an OS update is running"),
        Refusal::BackupRunning => failure("backupRunning", "a Home backup is running"),
        Refusal::RestoreRunning => failure("restoreRunning", "a Home restore is running"),
        Refusal::InMaintenance => failure("inMaintenance", "the Home is in Maintenance mode"),
        Refusal::RestartRunning => failure("restartRunning", "another service is being restarted"),
        Refusal::Failed(message) => failure("failed", message),
    }
}

fn failure(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

#[cfg(test)]
#[path = "daemon_tests.rs"]
mod tests;
