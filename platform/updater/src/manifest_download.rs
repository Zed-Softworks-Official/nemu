use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use crate::manifest::ManifestHostError;

const STALLED_BYTES_PER_SEC: &str = "1024";
const STATUS_CODE_LENGTH: usize = 3;

pub(crate) type Fetched = Result<Option<Vec<u8>>, ManifestHostError>;

static UNDERWAY: Mutex<BTreeMap<PathBuf, Arc<ManifestDownload>>> = Mutex::new(BTreeMap::new());

#[derive(Default)]
pub(crate) struct ManifestDownload {
    fetched: Mutex<Option<Fetched>>,
    ended: Condvar,
}

impl ManifestDownload {
    pub(crate) fn join_or_start(
        kept_at: &Path,
        fetch: impl FnOnce() -> Fetched + Send + 'static,
    ) -> Arc<Self> {
        let mut underway = lock(&UNDERWAY);
        if let Some(download) = underway.get(kept_at) {
            return Arc::clone(download);
        }
        let download = Arc::new(Self::default());
        let (running, kept_at) = (Arc::clone(&download), kept_at.to_path_buf());
        underway.insert(kept_at.clone(), Arc::clone(&download));
        std::thread::spawn(move || {
            let fetched = fetch();
            lock(&UNDERWAY).remove(&kept_at);
            *lock(&running.fetched) = Some(fetched);
            running.ended.notify_all();
        });
        download
    }

    pub(crate) fn wait_within(&self, limit: Duration) -> Option<Fetched> {
        self.ended
            .wait_timeout_while(lock(&self.fetched), limit, |fetched| fetched.is_none())
            .unwrap_or_else(|poison| poison.into_inner())
            .0
            .clone()
    }

    pub(crate) fn wait(&self) -> Fetched {
        loop {
            if let Some(fetched) = self.wait_within(Duration::MAX) {
                return fetched;
            }
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

pub(crate) fn download(
    url: &str,
    connect_secs: u32,
    stalled_after_secs: u32,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    let output = Command::new("curl")
        .args(["-sS", "-L", "--connect-timeout", &connect_secs.to_string()])
        .args(["--speed-limit", STALLED_BYTES_PER_SEC])
        .args(["--speed-time", &stalled_after_secs.to_string()])
        .args(["--max-filesize", &max_bytes.to_string()])
        .args(["-w", "%{http_code}"])
        .arg(url)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("could not run curl: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let mut body = output.stdout;
    let code = body.split_off(body.len().saturating_sub(STATUS_CODE_LENGTH));
    match code.as_slice() {
        b"200" => Ok(Some(body)),
        b"404" => Ok(None),
        code => Err(format!("HTTP {}", String::from_utf8_lossy(code))),
    }
}
