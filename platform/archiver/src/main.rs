//! The host Archiver (ADR-0049). `nemu-archiver.service` runs it with no
//! arguments. The Controller directory is `NEMU_DIR`, default `/opt/nemu`.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use archiver::daemon::{HostSource, SOCKET_PATH, discard_staged_restores, serve};
use archiver::{Host, Postgres, recover_interrupted_backup, recover_interrupted_restore};
use updater::{DockerComposeRuntime, HttpCoreHealth, SystemClock};

/// The real host the daemon's jobs run against.
struct Controller {
    dir: PathBuf,
    runtime: DockerComposeRuntime,
    database: Postgres,
    health: HttpCoreHealth,
    clock: SystemClock,
}

impl Controller {
    fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            runtime: DockerComposeRuntime::new(dir),
            database: Postgres::compose(dir),
            health: HttpCoreHealth::from_env(dir),
            clock: SystemClock,
        }
    }
}

impl<'a> HostSource<'a> for Controller {
    fn host(&'a self) -> Host<'a> {
        Host {
            controller_dir: &self.dir,
            runtime: &self.runtime,
            database: &self.database,
            health: &self.health,
            clock: &self.clock,
        }
    }
}

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("version") {
        println!("nemu-archiver {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let dir = std::env::var_os("NEMU_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/opt/nemu"));
    let controller = Arc::new(Controller::new(&dir));
    discard_staged_restores(&dir);
    if let Err(error) = recover_interrupted_backup(&controller.host()) {
        eprintln!("archiver: could not resume a service an interrupted backup paused: {error}");
    }
    if let Err(error) = recover_interrupted_restore(&controller.host()) {
        eprintln!("archiver: could not finish an interrupted restore: {error}");
    }
    let client_uid = std::env::var("NEMU_ARCHIVER_CLIENT_UID")
        .ok()
        .and_then(|uid| uid.parse().ok())
        .unwrap_or(updater::DEFAULT_CLIENT_UID);
    let socket = dir.join(SOCKET_PATH);
    let listener = match updater::bind_control_socket(&socket, client_uid) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("archiver: could not bind {}: {error}", socket.display());
            return ExitCode::FAILURE;
        }
    };
    eprintln!("archiver: listening on {}", socket.display());
    serve(listener, controller);
    ExitCode::SUCCESS
}
