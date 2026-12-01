use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use log_reader::{HostSource, NEMU_CORE_UID, SOCKET_PATH, bind, serve};

fn main() -> ExitCode {
    let dir = std::env::var_os("NEMU_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/opt/nemu"));
    let socket = std::env::var_os("NEMU_LOG_READER_SOCKET")
        .filter(|socket| !socket.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| dir.join(SOCKET_PATH));
    let client_uid = std::env::var("NEMU_LOG_READER_CLIENT_UID")
        .ok()
        .and_then(|uid| uid.parse().ok())
        .unwrap_or(NEMU_CORE_UID);
    let listener = match bind(&socket, client_uid) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("log-reader: could not bind {}: {error}", socket.display());
            return ExitCode::FAILURE;
        }
    };
    eprintln!("log-reader: listening on {}", socket.display());
    serve(listener, Arc::new(HostSource::new(dir)));
    ExitCode::SUCCESS
}
