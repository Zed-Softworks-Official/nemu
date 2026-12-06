//! The concrete Archiver client: [`ArchiverControl`] over the host Archiver's
//! Unix socket (ADR-0049). The wire is described in the `archiver` crate's
//! `daemon` module.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use nemu_home::archiver_control::{
    ARCHIVER_UNAVAILABLE, ArchiverControl, ArchiverError, BackupDestination, BackupEvents,
    BackupPrivateKey, BackupSummary, LastRestore, RestoreArchive, RestoreEvents, RestoreOutcome,
    RestoreSummary, StoredUpload,
};
use nemu_home::backup_key::BackupKeyHeader;
use nemu_home::devices::Protocol;
use serde_json::{Value, json};

/// Default path of the Archiver socket inside the `nemu-core` container, in
/// the same mount as the Updater's.
pub const DEFAULT_ARCHIVER_SOCKET: &str = "/run/nemu-updater/archiver.sock";
/// The longest the Archiver may go quiet during a backup.
const BACKUP_SILENCE: Duration = Duration::from_secs(10 * 60);
/// A quick question, such as the last restore's outcome.
const QUESTION_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the System status waits for the ping's answer. A stuck Archiver
/// still adds this to each sample and each System status read.
const PING_TIMEOUT: Duration = Duration::from_secs(2);
/// A restore answers once, after replacing the Home and its health gate.
const RESTORE_TIMEOUT: Duration = Duration::from_secs(60 * 60);
const DATA_PIECE: usize = 48 * 1024;

pub struct SocketArchiver {
    socket: PathBuf,
}

impl SocketArchiver {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
        }
    }

    fn connect(&self, timeout: Duration) -> Result<UnixStream, ArchiverError> {
        let stream = UnixStream::connect(&self.socket).map_err(|_| unavailable())?;
        stream
            .set_read_timeout(Some(timeout))
            .map_err(|error| ArchiverError::Unavailable(error.to_string()))?;
        Ok(stream)
    }
    /// Sends `request` and reads its one answer line, refused unless `ok`.
    fn ask(&self, request: &Value, timeout: Duration) -> Result<Value, ArchiverError> {
        let mut stream = self.connect(timeout)?;
        stream
            .set_write_timeout(Some(timeout))
            .map_err(|error| ArchiverError::Unavailable(error.to_string()))?;
        send(&mut stream, request)?;
        let answer = read_line(&mut BufReader::new(stream))?;
        if answer.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(error_of(&answer));
        }
        Ok(answer)
    }
}

fn unavailable() -> ArchiverError {
    ArchiverError::Unavailable(ARCHIVER_UNAVAILABLE.to_string())
}

fn send(stream: &mut UnixStream, value: &Value) -> Result<(), ArchiverError> {
    let mut line = value.to_string();
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|error| ArchiverError::Unavailable(format!("the Archiver went away: {error}")))
}

/// Sends the restore request. The private key goes straight into one
/// buffer, sized up front so it never moves, which is wiped once sent, as
/// the Archiver wipes the line it reads.
fn send_restore_request(
    stream: &mut UnixStream,
    key: &BackupPrivateKey,
    carry_over: &[u8],
) -> Result<(), ArchiverError> {
    let rest = json!({
        "op": "restore",
        "keyGeneration": key.generation(),
        "carryOver": BASE64.encode(carry_over),
        "input": { "kind": "stream" },
    })
    .to_string();
    const PREFIX: &str = "{\"privateKey\":\"";
    let key_len = base64::encoded_len(key.secret().len(), true).unwrap_or(64);
    let mut line = String::with_capacity(PREFIX.len() + key_len + 2 + rest.len());
    line.push_str(PREFIX);
    BASE64.encode_string(key.secret(), &mut line);
    line.push_str("\",");
    // `rest` without its opening brace, then the newline.
    line.push_str(&rest[1..]);
    line.push('\n');
    let sent = stream
        .write_all(line.as_bytes())
        .map_err(|error| ArchiverError::Unavailable(format!("the Archiver went away: {error}")));
    // SAFETY: zero bytes are valid UTF-8.
    nemu_home::archiver_control::wipe(unsafe { line.as_bytes_mut() });
    sent
}

fn read_line(reader: &mut BufReader<UnixStream>) -> Result<Value, ArchiverError> {
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => Err(ArchiverError::Unavailable(
            "the Archiver hung up".to_string(),
        )),
        Ok(_) => serde_json::from_str(&line)
            .map_err(|error| ArchiverError::Failed(format!("unreadable Archiver answer: {error}"))),
        Err(error) => Err(ArchiverError::Unavailable(format!(
            "the Archiver did not answer: {error}"
        ))),
    }
}

fn adapter(event: &Value) -> Option<Protocol> {
    match event.get("adapter")?.as_str()? {
        "zigbee" => Some(Protocol::Zigbee),
        "matter" => Some(Protocol::Matter),
        _ => None,
    }
}

/// The error a `done` event or a refusal carries.
fn error_of(answer: &Value) -> ArchiverError {
    let error = answer.get("error").cloned().unwrap_or(Value::Null);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("the Archiver refused")
        .to_string();
    match error
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default()
    {
        "updateRunning" => ArchiverError::UpdateRunning,
        "busy" => ArchiverError::Busy,
        "inMaintenance" => ArchiverError::InMaintenance,
        "tooLarge" => ArchiverError::TooLarge,
        "releaseUnknown" => ArchiverError::ReleaseUnknown,
        "newerRelease" => ArchiverError::NewerRelease {
            platform_version: error
                .get("platformVersion")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        },
        "wrongKey" => ArchiverError::WrongKey,
        "notAnArchive" => ArchiverError::NotAnArchive,
        "unsupportedFormat" => ArchiverError::UnsupportedFormat,
        "damaged" => ArchiverError::Damaged,
        "rolledBack" => ArchiverError::RolledBack(message),
        "rollbackFailed" => ArchiverError::RollbackFailed(message),
        _ => ArchiverError::Failed(message),
    }
}

impl ArchiverControl for SocketArchiver {
    fn backup(
        &self,
        key: &BackupKeyHeader,
        destination: &BackupDestination,
        events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError> {
        let mut stream = self.connect(BACKUP_SILENCE)?;
        let mut reader = BufReader::new(stream.try_clone().map_err(|_| unavailable())?);
        let output = match destination {
            BackupDestination::Stream => json!({ "kind": "stream" }),
            BackupDestination::Upload { url } => json!({ "kind": "upload", "url": url }),
        };
        let mut request = json!({
            "op": "backup",
            "publicKey": BASE64.encode(key.public_key),
            "keyGeneration": key.generation,
            "controllerId": key.controller_id,
            "identityKey": BASE64.encode(key.identity_key),
            "output": output,
        });
        if let Some(wrap) = &key.recovery_wrap {
            request["recoveryWrap"] = json!(BASE64.encode(wrap));
        }
        send(&mut stream, &request)?;
        loop {
            let event = read_line(&mut reader)?;
            match event.get("event").and_then(Value::as_str) {
                Some("blockDeviceManagement") => events.block_device_management(),
                Some("pausingAdapter") => {
                    if let Some(adapter) = adapter(&event) {
                        events.pausing_adapter(adapter);
                    }
                }
                Some("resumedAdapter") => {
                    if let Some(adapter) = adapter(&event) {
                        events.resumed_adapter(adapter);
                    }
                }
                Some("data") => {
                    let bytes = event
                        .get("bytes")
                        .and_then(Value::as_str)
                        .and_then(|text| BASE64.decode(text).ok())
                        .ok_or_else(|| ArchiverError::Failed("unreadable backup data".into()))?;
                    // Hanging up makes the Archiver resume its adapters and stop.
                    events.data(&bytes).map_err(ArchiverError::Failed)?;
                    continue;
                }
                Some("signArchive") => {
                    let digest = event
                        .get("digest")
                        .and_then(Value::as_str)
                        .and_then(|text| BASE64.decode(text).ok())
                        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                        .ok_or_else(|| ArchiverError::Failed("unreadable archive digest".into()))?;
                    let signature = events.sign_archive(&digest);
                    send(
                        &mut stream,
                        &json!({ "ack": true, "signature": BASE64.encode(signature) }),
                    )?;
                    continue;
                }
                Some("done") => return summary_of(&event),
                _ => return Err(error_of(&event)),
            }
            send(&mut stream, &json!({ "ack": true }))?;
        }
    }

    fn restore(
        &self,
        key: BackupPrivateKey,
        archive: RestoreArchive,
        carry_over: &[u8],
        events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError> {
        let mut stream = self.connect(RESTORE_TIMEOUT)?;
        send_restore_request(&mut stream, &key, carry_over)?;
        drop(key);
        let mut writer = stream.try_clone().map_err(|_| unavailable())?;
        // The Archiver may answer before it has read everything, so the
        // archive goes on its own thread.
        let writer = std::thread::spawn(move || stream_archive(archive, &mut writer));
        let mut reader = BufReader::new(stream);
        let answer = loop {
            match read_line(&mut reader) {
                Ok(event) if event.get("event").and_then(Value::as_str) == Some("accepted") => {
                    events.accepted();
                }
                other => break other,
            }
        };
        drop(writer);
        let answer = answer?;
        if answer.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(error_of(&answer));
        }
        let restored = answer.get("restore").cloned().unwrap_or(Value::Null);
        Ok(RestoreSummary {
            platform_version: restored
                .get("platformVersion")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            migrated: restored
                .get("migrated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError> {
        let answer = self.ask(&json!({ "op": "lastRestore" }), QUESTION_TIMEOUT)?;
        let restore = answer.get("restore").unwrap_or(&Value::Null);
        Ok(outcome_of(restore).map(|outcome| LastRestore {
            outcome,
            carry_over: restore
                .get("carryOver")
                .and_then(Value::as_str)
                .and_then(|text| BASE64.decode(text).ok())
                .unwrap_or_default(),
        }))
    }
    fn answers(&self) -> bool {
        self.ask(&json!({ "op": "ping" }), PING_TIMEOUT).is_ok()
    }
}

fn outcome_of(restore: &Value) -> Option<RestoreOutcome> {
    let number = |name: &str| restore.get(name).and_then(Value::as_u64).unwrap_or(0);
    let text = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    match restore.get("state")?.as_str()? {
        "running" => Some(RestoreOutcome::Running {
            started_at: number("startedAt"),
        }),
        "restored" => Some(RestoreOutcome::Restored {
            started_at: number("startedAt"),
            finished_at: number("finishedAt"),
            platform_version: text(restore.get("platformVersion")),
            migrated: restore
                .get("migrated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }),
        "failed" => {
            let error = error_of(restore);
            Some(RestoreOutcome::Failed {
                started_at: number("startedAt"),
                finished_at: number("finishedAt"),
                code: error.code().to_string(),
                message: text(restore.pointer("/error/message")),
                platform_version: match error {
                    ArchiverError::NewerRelease { platform_version } => Some(platform_version),
                    _ => None,
                },
            })
        }
        _ => None,
    }
}

/// Streams the archive, then its end. An archive that fails to read is cut
/// off without an end, so the Archiver stages nothing and stops nothing.
fn stream_archive(mut archive: Box<dyn Read + Send>, writer: &mut UnixStream) {
    let mut piece = vec![0u8; DATA_PIECE];
    loop {
        let read = match archive.read(&mut piece) {
            Ok(0) => break,
            Err(_) => {
                let _ = writer.shutdown(std::net::Shutdown::Both);
                return;
            }
            Ok(read) => read,
        };
        if send(writer, &json!({ "data": BASE64.encode(&piece[..read]) })).is_err() {
            return;
        }
    }
    let _ = send(writer, &json!({ "end": true }));
}

fn summary_of(done: &Value) -> Result<BackupSummary, ArchiverError> {
    if done.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(error_of(done));
    }
    let backup = done.get("backup").cloned().unwrap_or(Value::Null);
    let number = |name: &str| backup.get(name).and_then(Value::as_u64).unwrap_or(0);
    Ok(BackupSummary {
        bytes: number("bytes"),
        created_at: number("createdAt"),
        key_generation: u32::try_from(number("keyGeneration")).unwrap_or(0),
        platform_version: backup
            .get("platformVersion")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        upload: stored_upload(&backup),
    })
}

/// Where an upload went and the SHA-256 of what was sent, when both are
/// there.
fn stored_upload(backup: &Value) -> Option<StoredUpload> {
    let text = |pointer: &str| backup.pointer(pointer)?.as_str().map(str::to_string);
    Some(StoredUpload {
        storage_id: text("/upload/storageId")?,
        sha256: text("/sha256")?,
    })
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;

    use nemu_home::archiver_control::{
        ArchiverControl, ArchiverError, BackupDestination, BackupEvents, BackupPrivateKey,
        LastRestore, RestoreEvents, RestoreOutcome, StoredUpload,
    };
    use nemu_home::backup_key::BackupKeyHeader;
    use nemu_home::devices::Protocol;
    use serde_json::{Value, json};

    use super::SocketArchiver;

    fn socket_path() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = PathBuf::from(format!(
            "/tmp/nemu-core-archiver-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("archiver.sock")
    }

    /// An Archiver that sends `script` one line at a time, reading one line
    /// from Core after each line marked `true`. Returns every line Core sent.
    fn fake_archiver(script: Vec<(Value, bool)>) -> (PathBuf, std::thread::JoinHandle<Vec<Value>>) {
        let socket = socket_path();
        let listener = UnixListener::bind(&socket).unwrap();
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            let mut seen = Vec::new();
            let read = |reader: &mut BufReader<_>, seen: &mut Vec<Value>| {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                seen.push(serde_json::from_str(&line).unwrap());
            };
            read(&mut reader, &mut seen);
            for (line, answered) in script {
                writer.write_all(format!("{line}\n").as_bytes()).unwrap();
                if answered {
                    read(&mut reader, &mut seen);
                }
            }
            seen
        });
        (socket, handle)
    }

    fn key(generation: u32) -> BackupKeyHeader {
        BackupKeyHeader {
            controller_id: "controller-1".into(),
            identity_key: [3; 32],
            generation,
            public_key: [9; 32],
            recovery_wrap: Some(b"wrap".to_vec()),
        }
    }

    #[derive(Default)]
    struct Accepted(bool);

    impl RestoreEvents for Accepted {
        fn accepted(&mut self) {
            self.0 = true;
        }
    }

    #[derive(Default)]
    struct Recorder {
        events: Vec<String>,
        data: Vec<u8>,
    }

    impl BackupEvents for Recorder {
        fn block_device_management(&mut self) {
            self.events.push("block".into());
        }

        fn pausing_adapter(&mut self, adapter: Protocol) {
            self.events.push(format!("pausing {adapter}"));
        }

        fn resumed_adapter(&mut self, adapter: Protocol) {
            self.events.push(format!("resumed {adapter}"));
        }

        fn sign_archive(&mut self, _digest: &[u8; 32]) -> [u8; 64] {
            [5; 64]
        }

        fn data(&mut self, bytes: &[u8]) -> Result<(), String> {
            self.data.extend_from_slice(bytes);
            Ok(())
        }
    }

    #[test]
    fn a_backup_passes_each_event_on_acknowledges_it_and_gathers_the_archive() {
        let (socket, archiver) = fake_archiver(vec![
            (json!({ "event": "blockDeviceManagement" }), true),
            (
                json!({ "event": "pausingAdapter", "adapter": "zigbee" }),
                true,
            ),
            (json!({ "event": "data", "bytes": "TkVNVQ==" }), false),
            (
                json!({ "event": "resumedAdapter", "adapter": "zigbee" }),
                true,
            ),
            (json!({ "event": "data", "bytes": "SE9NRQ==" }), false),
            (
                json!({ "event": "done", "ok": true, "backup": {
                    "bytes": 8, "createdAt": 1_700_000_000u64, "keyGeneration": 3,
                    "platformVersion": "0.4.10",
                }}),
                false,
            ),
        ]);
        let mut recorder = Recorder::default();

        let summary = SocketArchiver::new(&socket)
            .backup(&key(3), &BackupDestination::Stream, &mut recorder)
            .expect("backup");

        assert_eq!(summary.bytes, 8);
        assert_eq!(summary.key_generation, 3);
        assert_eq!(summary.platform_version, "0.4.10");
        assert_eq!(recorder.data, b"NEMUHOME");
        assert_eq!(
            recorder.events,
            ["block", "pausing zigbee", "resumed zigbee"]
        );
        let seen = archiver.join().unwrap();
        assert_eq!(seen[0]["op"], "backup");
        assert_eq!(seen[0]["keyGeneration"], 3);
        assert_eq!(seen[0]["controllerId"], "controller-1");
        assert_eq!(seen[0]["output"]["kind"], "stream");
        assert_eq!(seen[0]["recoveryWrap"], "d3JhcA==");
        assert!(seen[0].get("privateKey").is_none());
        assert_eq!(seen[1..], vec![json!({ "ack": true }); 3]);
    }

    #[test]
    fn an_uploaded_backup_names_the_stored_upload() {
        let (socket, archiver) = fake_archiver(vec![(
            json!({ "event": "done", "ok": true, "backup": {
                "bytes": 8, "createdAt": 1_700_000_000u64, "keyGeneration": 3,
                "platformVersion": "0.4.10", "upload": { "storageId": "kg2storage" },
                "sha256": "c2hhMjU2",
            }}),
            false,
        )]);

        let summary = SocketArchiver::new(&socket)
            .backup(
                &key(3),
                &BackupDestination::Upload {
                    url: "https://convex.test/api/storage/upload?token=t".into(),
                },
                &mut Recorder::default(),
            )
            .expect("backup");

        assert_eq!(
            summary.upload,
            Some(StoredUpload {
                storage_id: "kg2storage".into(),
                sha256: "c2hhMjU2".into(),
            })
        );
        let seen = archiver.join().unwrap();
        assert_eq!(
            seen[0]["output"],
            json!({ "kind": "upload", "url": "https://convex.test/api/storage/upload?token=t" })
        );
    }

    #[test]
    fn a_skipped_backup_says_an_update_is_running() {
        let (socket, _archiver) = fake_archiver(vec![(
            json!({ "event": "done", "ok": false, "error": {
                "code": "updateRunning", "message": "skipped: Update running",
            }}),
            false,
        )]);

        let result = SocketArchiver::new(&socket).backup(
            &key(1),
            &BackupDestination::Upload {
                url: "https://example.test/upload".into(),
            },
            &mut Recorder::default(),
        );

        assert_eq!(result, Err(ArchiverError::UpdateRunning));
        assert_eq!(result.unwrap_err().to_string(), "skipped: Update running");
    }

    #[test]
    fn a_restore_streams_the_archive_and_names_a_newer_release() {
        let socket = socket_path();
        let listener = UnixListener::bind(&socket).unwrap();
        let archiver = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
            let request: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
            let mut data = Vec::new();
            for line in lines {
                let line: Value = serde_json::from_str(&line.unwrap()).unwrap();
                if line["end"] == true {
                    break;
                }
                data.push(line["data"].as_str().unwrap().to_string());
            }
            let mut writer = stream;
            writer
                .write_all(
                    format!(
                        "{}\n",
                        json!({ "event": "done", "ok": false, "error": {
                            "code": "newerRelease", "platformVersion": "0.5.0",
                            "message": "newer",
                        }})
                    )
                    .as_bytes(),
                )
                .unwrap();
            (request, data)
        });
        let archive: Box<dyn Read + Send> = Box::new(&b"NEMUHOME archive"[..]);

        let result = SocketArchiver::new(&socket).restore(
            BackupPrivateKey::new([7; 32], 4),
            archive,
            b"kept",
            &mut Accepted::default(),
        );

        assert_eq!(
            result,
            Err(ArchiverError::NewerRelease {
                platform_version: "0.5.0".into()
            })
        );
        let (request, data) = archiver.join().unwrap();
        assert_eq!(request["op"], "restore");
        assert_eq!(
            request["privateKey"],
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc="
        );
        assert_eq!(request["keyGeneration"], 4);
        assert_eq!(request["carryOver"], "a2VwdA==");
        assert_eq!(request["input"]["kind"], "stream");
        assert_eq!(data, ["TkVNVUhPTUUgYXJjaGl2ZQ=="]);
    }

    #[test]
    fn a_pinged_archiver_answers() {
        let (socket, archiver) = fake_archiver(vec![(json!({ "ok": true }), false)]);

        assert!(SocketArchiver::new(&socket).answers());
        assert_eq!(archiver.join().unwrap(), [json!({ "op": "ping" })]);
    }

    #[test]
    fn an_archiver_that_refuses_its_ping_does_not_answer() {
        let (socket, _archiver) = fake_archiver(vec![(
            json!({ "ok": false, "code": "badRequest", "message": "unknown op" }),
            false,
        )]);

        assert!(!SocketArchiver::new(&socket).answers());
    }

    #[test]
    fn a_missing_archiver_does_not_answer() {
        assert!(!SocketArchiver::new("/nonexistent/archiver.sock").answers());
    }

    #[test]
    fn a_missing_archiver_is_unavailable() {
        let result = SocketArchiver::new("/nonexistent/archiver.sock").backup(
            &key(1),
            &BackupDestination::Stream,
            &mut Recorder::default(),
        );
        assert_eq!(result.unwrap_err().code(), "archiver_unavailable");
    }

    #[test]
    fn a_restore_says_when_the_archiver_accepts_it() {
        let (socket, _archiver) = fake_archiver(vec![
            (json!({ "event": "accepted" }), false),
            (
                json!({ "event": "done", "ok": true, "restore": {
                    "platformVersion": "0.4.10", "migrated": true,
                }}),
                false,
            ),
        ]);
        let mut accepted = Accepted::default();

        let summary = SocketArchiver::new(&socket)
            .restore(
                BackupPrivateKey::new([7; 32], 4),
                Box::new(&b"NEMUHOME archive"[..]),
                &[],
                &mut accepted,
            )
            .expect("restore");

        assert!(accepted.0);
        assert!(summary.migrated);
    }

    #[test]
    fn the_last_restore_outcome_is_read_from_the_archiver() {
        let (socket, archiver) = fake_archiver(vec![(
            json!({ "ok": true, "restore": {
                "state": "failed", "startedAt": 10, "finishedAt": 20, "carryOver": "a2VwdA==",
                "error": { "code": "newerRelease", "message": "newer", "platformVersion": "0.5.0" },
            }}),
            false,
        )]);

        let outcome = SocketArchiver::new(&socket).last_restore().unwrap();

        assert_eq!(
            outcome,
            Some(LastRestore {
                outcome: RestoreOutcome::Failed {
                    started_at: 10,
                    finished_at: 20,
                    code: "backup_newer_release".into(),
                    message: "newer".into(),
                    platform_version: Some("0.5.0".into()),
                },
                carry_over: b"kept".to_vec(),
            })
        );
        assert_eq!(archiver.join().unwrap(), [json!({ "op": "lastRestore" })]);

        let (socket, _archiver) =
            fake_archiver(vec![(json!({ "ok": true, "restore": null }), false)]);
        assert_eq!(SocketArchiver::new(&socket).last_restore().unwrap(), None);
    }
}
