use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::archive::ArchiveError;
use crate::backup::{BackupError, BackupRequest, SIZE_CAP, backup};
use crate::host::{CoreLink, Host};
use crate::keys::{BackupPrivateKey, BackupPublicKey};
use crate::restore::{
    RestoreError, RestoreRequest, RestoreSummary, StagedArchive, hold_host, restore_with,
};
use crate::stores::Adapter;

pub const SOCKET_PATH: &str = "run/archiver.sock";
const DATA_PIECE: usize = 48 * 1024;
const RESTORE_UPLOAD_SILENCE: Duration = Duration::from_secs(3 * 60);

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    #[serde(rename_all = "camelCase")]
    Backup {
        public_key: String,
        key_generation: u32,
        controller_id: String,
        identity_key: String,
        #[serde(default)]
        recovery_wrap: Option<String>,
        output: Output,
    },
    #[serde(rename_all = "camelCase")]
    Restore {
        private_key: String,
        key_generation: u32,
        #[serde(default)]
        carry_over: Option<String>,
        input: Input,
    },
    LastRestore,
    Ping,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Output {
    Stream,
    #[serde(rename_all = "camelCase")]
    Upload {
        url: String,
        #[serde(default)]
        max_bytes: Option<u64>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Input {
    Stream,
}

pub fn serve<H>(listener: UnixListener, host: Arc<H>)
where
    H: for<'a> HostSource<'a> + Send + Sync + 'static,
{
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            let host = host.host();
            if let Err(error) = handle(stream, &host) {
                eprintln!("archiver: connection ended: {error}");
            }
        });
    }
}

pub trait HostSource<'a> {
    fn host(&'a self) -> Host<'a>;
}

pub fn handle(stream: UnixStream, host: &Host<'_>) -> io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut writer = stream;
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let request = match serde_json::from_str::<Request>(&line) {
        Ok(request) => request,
        Err(error) => {
            wipe_string(&mut line);
            return send(&mut writer, &failure("badRequest", &error.to_string()));
        }
    };
    match request {
        Request::Ping => send(&mut writer, &json!({ "ok": true })),
        Request::LastRestore => send(
            &mut writer,
            &json!({ "ok": true, "restore": read_last_restore(host.controller_dir) }),
        ),
        Request::Backup {
            public_key,
            key_generation,
            controller_id,
            identity_key,
            recovery_wrap,
            output,
        } => {
            let Some(key) = decode_key(&public_key) else {
                return send(&mut writer, &failure("badRequest", "invalid public key"));
            };
            let Some(identity_key) = decode_key(&identity_key) else {
                return send(&mut writer, &failure("badRequest", "invalid identity key"));
            };
            let recovery_wrap = match recovery_wrap.map(|wrap| BASE64.decode(wrap)).transpose() {
                Ok(wrap) => wrap,
                Err(_) => {
                    return send(
                        &mut writer,
                        &failure("badRequest", "invalid Recovery Key wrap"),
                    );
                }
            };
            let request = BackupRequest {
                key: BackupPublicKey {
                    key,
                    generation: key_generation,
                },
                controller_id,
                identity_key,
                recovery_wrap,
            };
            crate::priority::lower_this_thread();
            let mut core = SocketCore {
                reader: &mut reader,
                writer: writer.try_clone()?,
            };
            let result = match output {
                Output::Stream => {
                    let mut sink = DataEvents {
                        writer: writer.try_clone()?,
                    };
                    backup(host, &request, &mut core, &mut sink, SIZE_CAP)
                        .map(|summary| (summary, Value::Null, Value::Null))
                }
                Output::Upload { url, max_bytes } => upload(&url, |sink| {
                    let cap = max_bytes.map_or(SIZE_CAP, |max| max.min(SIZE_CAP));
                    backup(host, &request, &mut core, sink, cap)
                }),
            };
            let done = match result {
                Ok((summary, receipt, sha256)) => json!({
                    "event": "done",
                    "ok": true,
                    "backup": {
                        "bytes": summary.bytes,
                        "createdAt": summary.created_at,
                        "keyGeneration": summary.key_generation,
                        "platformVersion": summary.platform_version,
                        "upload": receipt,
                        "sha256": sha256,
                    },
                }),
                Err(error) => done_failure(backup_code(&error), &error.to_string(), None),
            };
            send(&mut writer, &done)
        }
        Request::Restore {
            mut private_key,
            key_generation,
            carry_over,
            input: Input::Stream,
        } => {
            let secret = decode_key(&private_key);
            wipe_string(&mut private_key);
            wipe_string(&mut line);
            let Some(mut secret) = secret else {
                return send(&mut writer, &failure("badRequest", "invalid private key"));
            };
            let request = RestoreRequest {
                key: BackupPrivateKey::new(secret, key_generation),
            };
            crate::keys::wipe(&mut secret);
            let started_at = host.clock.now();
            let carry_over = carry_over.map_or(Value::Null, Value::String);
            let mut accepted_writer = writer.try_clone()?;
            let running_carry_over = carry_over.clone();
            let mut accepted = move || {
                let mut running = json!({ "state": "running", "startedAt": started_at });
                running["carryOver"] = running_carry_over.clone();
                write_last_restore(host.controller_dir, &running);
                let _ = send(&mut accepted_writer, &json!({ "event": "accepted" }));
            };
            reader
                .get_ref()
                .set_read_timeout(Some(RESTORE_UPLOAD_SILENCE))?;
            let mut input = DataLines {
                reader: &mut reader,
                piece: Vec::new(),
                position: 0,
                ended: false,
            };
            let result = hold_host(host).and_then(|held| {
                staged(host.controller_dir, &mut input, RESTORE_CAP, |staged| {
                    restore_with(host, held, request, staged, &mut accepted)
                })
            });
            if !matches!(
                result,
                Err(RestoreError::Busy | RestoreError::OsUpdateRunning)
            ) {
                let mut outcome = last_restore(&result, started_at, host.clock.now());
                outcome["carryOver"] = carry_over;
                write_last_restore(host.controller_dir, &outcome);
            }
            let done = match result {
                Ok(summary) => json!({
                    "event": "done",
                    "ok": true,
                    "restore": {
                        "platformVersion": summary.platform_version,
                        "migrated": summary.migrated,
                    },
                }),
                Err(error) => {
                    let release = match &error {
                        RestoreError::NewerRelease { platform_version } => {
                            Some(platform_version.clone())
                        }
                        _ => None,
                    };
                    done_failure(restore_code(&error), &error.to_string(), release)
                }
            };
            send(&mut writer, &done)
        }
    }
}

fn wipe_string(text: &mut String) {
    // SAFETY: zero bytes are valid UTF-8.
    crate::keys::wipe(unsafe { text.as_bytes_mut() });
    text.clear();
}

fn decode_key(text: &str) -> Option<[u8; 32]> {
    BASE64
        .decode(text)
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
}

fn send(writer: &mut UnixStream, value: &Value) -> io::Result<()> {
    let mut line = serde_json::to_vec(value).map_err(io::Error::other)?;
    line.push(b'\n');
    writer.write_all(&line)?;
    writer.flush()
}

fn failure(code: &str, message: &str) -> Value {
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

fn done_failure(code: &str, message: &str, platform_version: Option<String>) -> Value {
    let mut error = json!({ "code": code, "message": message });
    if let Some(version) = platform_version {
        error["platformVersion"] = Value::String(version);
    }
    json!({ "event": "done", "ok": false, "error": error })
}

fn backup_code(error: &BackupError) -> &'static str {
    match error {
        BackupError::UpdateRunning => "updateRunning",
        BackupError::OsUpdateRunning => "osUpdateRunning",
        BackupError::Busy => "busy",
        BackupError::InMaintenance => "inMaintenance",
        BackupError::TooLarge(_) => "tooLarge",
        BackupError::ReleaseUnknown => "releaseUnknown",
        BackupError::Failed(_) => "failed",
    }
}

fn restore_code(error: &RestoreError) -> &'static str {
    match error {
        RestoreError::Busy => "busy",
        RestoreError::OsUpdateRunning => "osUpdateRunning",
        RestoreError::NewerRelease { .. } => "newerRelease",
        RestoreError::ReleaseUnknown => "releaseUnknown",
        RestoreError::Archive(ArchiveError::WrongKey) => "wrongKey",
        RestoreError::Archive(ArchiveError::NotAnArchive) => "notAnArchive",
        RestoreError::Archive(ArchiveError::UnsupportedFormat(_)) => "unsupportedFormat",
        RestoreError::Archive(_) => "damaged",
        RestoreError::RolledBack(_) => "rolledBack",
        RestoreError::RollbackFailed(_) => "rollbackFailed",
        RestoreError::Failed(_) => "failed",
    }
}

struct SocketCore<'a> {
    reader: &'a mut BufReader<UnixStream>,
    writer: UnixStream,
}

impl SocketCore<'_> {
    fn tell(&mut self, event: Value) -> Result<(), String> {
        self.ask(event).map(|_| ())
    }

    fn ask(&mut self, event: Value) -> Result<Value, String> {
        send(&mut self.writer, &event).map_err(|error| format!("Core is gone: {error}"))?;
        let mut line = String::new();
        self.reader
            .read_line(&mut line)
            .map_err(|error| format!("Core is gone: {error}"))?;
        let answer: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        if answer.get("ack").and_then(Value::as_bool) == Some(true) {
            Ok(answer)
        } else {
            Err(answer
                .get("error")
                .and_then(Value::as_str)
                .map_or_else(|| "Core refused".to_string(), str::to_string))
        }
    }
}

impl CoreLink for SocketCore<'_> {
    fn block_device_management(&mut self) -> Result<(), String> {
        self.tell(json!({ "event": "blockDeviceManagement" }))
    }

    fn pausing_adapter(&mut self, adapter: Adapter) -> Result<(), String> {
        self.tell(json!({ "event": "pausingAdapter", "adapter": adapter }))
    }

    fn resumed_adapter(&mut self, adapter: Adapter) -> Result<(), String> {
        self.tell(json!({ "event": "resumedAdapter", "adapter": adapter }))
    }

    fn sign_archive(&mut self, digest: &[u8; 32]) -> Result<[u8; 64], String> {
        let answer =
            self.ask(json!({ "event": "signArchive", "digest": BASE64.encode(digest) }))?;
        answer
            .get("signature")
            .and_then(Value::as_str)
            .and_then(|text| BASE64.decode(text).ok())
            .and_then(|bytes| <[u8; 64]>::try_from(bytes).ok())
            .ok_or_else(|| "Core sent no signature".to_string())
    }
}

struct DataEvents {
    writer: UnixStream,
}

impl Write for DataEvents {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let taken = bytes.len().min(DATA_PIECE);
        send(
            &mut self.writer,
            &json!({ "event": "data", "bytes": BASE64.encode(&bytes[..taken]) }),
        )?;
        Ok(taken)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.writer.flush()
    }
}

struct DataLines<'a> {
    reader: &'a mut BufReader<UnixStream>,
    piece: Vec<u8>,
    position: usize,
    ended: bool,
}

impl Read for DataLines<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.position == self.piece.len() {
            if self.ended {
                return Ok(0);
            }
            let mut line = String::new();
            if self.reader.read_line(&mut line)? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let value: Value = serde_json::from_str(&line)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            if value.get("end").and_then(Value::as_bool) == Some(true) {
                self.ended = true;
                continue;
            }
            let data = value
                .get("data")
                .and_then(Value::as_str)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "expected data"))?;
            self.piece = BASE64
                .decode(data)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            self.position = 0;
        }
        let taken = out.len().min(self.piece.len() - self.position);
        out[..taken].copy_from_slice(&self.piece[self.position..self.position + taken]);
        self.position += taken;
        Ok(taken)
    }
}

const INCOMING_RESTORE: &str = "archiver/incoming-restore";
const LAST_RESTORE: &str = "archiver/last-restore.json";

const RESTORE_CAP: u64 = SIZE_CAP + 4096;

pub(crate) fn staged<T>(
    controller_dir: &Path,
    input: &mut dyn Read,
    cap: u64,
    job: impl FnOnce(&mut dyn StagedArchive) -> Result<T, RestoreError>,
) -> Result<T, RestoreError> {
    let mut name = [0u8; 8];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut name);
    let name: String = name.iter().map(|byte| format!("{byte:02x}")).collect();
    let path = controller_dir.join(format!("{INCOMING_RESTORE}-{name}"));
    let mut stage = || -> Result<std::fs::File, ArchiveError> {
        let io = |error: io::Error| ArchiveError::from_io(&error);
        std::fs::create_dir_all(path.parent().expect("a parent")).map_err(io)?;
        let mut file = std::fs::File::options()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(io)?;
        let copied = io::copy(&mut input.take(cap + 1), &mut file).map_err(io)?;
        if copied > cap {
            return Err(ArchiveError::TooLarge(cap));
        }
        file.sync_all().map_err(io)?;
        io::Seek::rewind(&mut file).map_err(io)?;
        Ok(file)
    };
    let result = match stage() {
        Ok(file) => job(&mut io::BufReader::new(file)),
        Err(error) => Err(RestoreError::Archive(error)),
    };
    let _ = std::fs::remove_file(&path);
    result
}

pub fn discard_staged_restores(controller_dir: &Path) {
    let dir = controller_dir.join(INCOMING_RESTORE);
    let (Some(parent), Some(prefix)) = (dir.parent(), dir.file_name()) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(&*prefix.to_string_lossy())
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn last_restore(
    result: &Result<RestoreSummary, RestoreError>,
    started_at: u64,
    finished_at: u64,
) -> Value {
    match result {
        Ok(summary) => json!({
            "state": "restored",
            "startedAt": started_at,
            "finishedAt": finished_at,
            "platformVersion": summary.platform_version,
            "migrated": summary.migrated,
        }),
        Err(error) => {
            let mut failed = json!({
                "state": "failed",
                "startedAt": started_at,
                "finishedAt": finished_at,
                "error": { "code": restore_code(error), "message": error.to_string() },
            });
            if let RestoreError::NewerRelease { platform_version } = error {
                failed["error"]["platformVersion"] = json!(platform_version);
            }
            failed
        }
    }
}

fn write_last_restore(controller_dir: &Path, outcome: &Value) {
    let path = controller_dir.join(LAST_RESTORE);
    let staged = path.with_extension("next");
    let write = || -> io::Result<()> {
        std::fs::create_dir_all(path.parent().expect("a parent"))?;
        std::fs::write(
            &staged,
            serde_json::to_vec(outcome).map_err(io::Error::other)?,
        )?;
        std::fs::rename(&staged, &path)
    };
    if let Err(error) = write() {
        eprintln!("archiver: could not keep the restore outcome: {error}");
    }
}

fn read_last_restore(controller_dir: &Path) -> Value {
    std::fs::read(controller_dir.join(LAST_RESTORE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

fn upload<T>(
    url: &str,
    job: impl FnOnce(&mut dyn Write) -> Result<T, BackupError>,
) -> Result<(T, Value, Value), BackupError> {
    let mut curl = Command::new("curl")
        .args([
            "-sS",
            "-f",
            "--proto",
            "=http,https",
            "-X",
            "POST",
            "-T",
            "-",
        ])
        .args(["-H", "Content-Type: application/octet-stream", "--", url])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| BackupError::Failed(format!("could not upload: {error}")))?;
    let mut stdin = Hashing {
        inner: curl.stdin.take().expect("piped stdin"),
        digest: Sha256::new(),
    };
    let result = job(&mut stdin);
    let sha256 = BASE64.encode(stdin.digest.finalize());
    drop(stdin.inner);
    if result.is_err() {
        let _ = curl.kill();
    }
    let output = curl
        .wait_with_output()
        .map_err(|error| BackupError::Failed(format!("could not upload: {error}")))?;
    let value = result?;
    if output.status.success() {
        let receipt = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        Ok((value, receipt, Value::String(sha256)))
    } else {
        Err(BackupError::Failed(format!(
            "the upload failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )))
    }
}

struct Hashing<W> {
    inner: W,
    digest: Sha256,
}

impl<W: Write> Write for Hashing<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(bytes)?;
        self.digest.update(&bytes[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
#[path = "daemon_tests.rs"]
mod tests;
