use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use restarter::daemon::{SOCKET_PATH, serve};
use restarter::{AutomaticRestarts, ControllerHost, Restarter};

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("version") {
        println!("nemu-restarter {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let dir = std::env::var_os("NEMU_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/opt/nemu"));
    let restarter = Arc::new(Restarter::open(&dir, Box::new(ControllerHost::new(&dir))));
    let socket = dir.join(SOCKET_PATH);
    let listener = match updater::bind_control_socket(&socket, updater::DEFAULT_CLIENT_UID) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("restarter: could not bind {}: {error}", socket.display());
            return ExitCode::FAILURE;
        }
    };
    eprintln!("restarter: listening on {}", socket.display());
    let automatic = AutomaticRestarts::new(Arc::clone(&restarter));
    std::thread::spawn(move || automatic.run());
    serve(listener, restarter);
    ExitCode::SUCCESS
}
