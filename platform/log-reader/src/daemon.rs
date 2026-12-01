use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::sync::Arc;

use crate::{LogSource, handle_connection};

pub const SOCKET_PATH: &str = "run/logs.sock";
pub const NEMU_CORE_UID: u32 = 10001;

/// Binds the socket. A stale socket from an earlier run is removed. The
/// directory only lets others traverse it; the socket belongs to `client_uid`
/// with mode 0600, so only `nemu-core` (and root) can connect.
pub fn bind(socket: &Path, client_uid: u32) -> std::io::Result<UnixListener> {
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent)?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o711))?;
    }
    if socket.exists() {
        std::fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    chown_if_root(socket, client_uid)?;
    Ok(listener)
}

fn chown_if_root(path: &Path, uid: u32) -> std::io::Result<()> {
    let bytes = std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str());
    let path = std::ffi::CString::new(bytes)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if unsafe { libc::geteuid() } != 0 {
        return Ok(());
    }
    // SAFETY: `path` is a NUL-terminated C string that outlives the call. A gid of `u32::MAX`
    // is `(gid_t)-1`, which leaves the group unchanged.
    let rc = unsafe { libc::chown(path.as_ptr(), uid, u32::MAX) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// Answers each connection on its own thread until the process exits.
pub fn serve<S: LogSource + 'static>(listener: UnixListener, source: Arc<S>) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let source = Arc::clone(&source);
        std::thread::spawn(move || handle_connection(stream, source.as_ref()));
    }
}
