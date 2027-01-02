use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use crate::manifest::ManifestHostError;

const STALLED_BYTES_PER_SEC: &str = "1024";
const ETAG_AND_STATUS: &str = "\n%header{etag}\n%{http_code}";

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

pub(crate) struct KnownManifest {
    pub(crate) bytes: Vec<u8>,
    pub(crate) etag: String,
}

pub(crate) enum Answer {
    Sent {
        bytes: Vec<u8>,
        etag: Option<String>,
    },
    Unchanged(Vec<u8>),
    Missing,
}

pub(crate) fn download(
    url: &str,
    connect_secs: u32,
    stalled_after_secs: u32,
    max_bytes: u64,
    known: Option<KnownManifest>,
) -> Result<Answer, String> {
    let mut curl = Command::new("curl");
    if let Some(KnownManifest { etag, .. }) = &known {
        curl.args(["-H", &format!("If-None-Match: {etag}")]);
    }
    let output = curl
        .args(["-sS", "-L", "--connect-timeout", &connect_secs.to_string()])
        .args(["--speed-limit", STALLED_BYTES_PER_SEC])
        .args(["--speed-time", &stalled_after_secs.to_string()])
        .args(["--max-filesize", &max_bytes.to_string()])
        .args(["-w", ETAG_AND_STATUS])
        .arg(url)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("could not run curl: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let mut bytes = output.stdout;
    let mut parts = bytes.rsplitn(3, |byte| *byte == b'\n');
    let [Some(status), Some(etag), Some(body)] = [(); 3].map(|()| parts.next()) else {
        return Err("curl did not report the response".to_string());
    };
    let (status, etag) = (text(status), text(etag));
    let length = body.len();
    bytes.truncate(length);
    match (status.as_str(), known) {
        ("200", _) => Ok(Answer::Sent {
            bytes,
            etag: Some(etag).filter(|etag| !etag.is_empty()),
        }),
        ("304", Some(known)) => Ok(Answer::Unchanged(known.bytes)),
        ("404", _) => Ok(Answer::Missing),
        _ => Err(format!("HTTP {status}")),
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
