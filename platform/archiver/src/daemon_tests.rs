use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};
use updater::fakes::{FakeClock, FakeHealth, FakeRuntime};
use updater::{HostJob, HostLock, HostLockError};

use super::handle;
use crate::database::Database;
use crate::host::Host;
use crate::keys::BackupPrivateKey;

#[derive(Default)]
struct MemoryDatabase {
    live: Mutex<Vec<u8>>,
    aside: Mutex<Option<Vec<u8>>>,
}

impl Database for MemoryDatabase {
    fn dump(&self, out: &mut dyn Write) -> Result<(), String> {
        out.write_all(&self.live.lock().unwrap())
            .map_err(|error| error.to_string())
    }

    fn set_aside(&self) -> Result<(), String> {
        let live = std::mem::take(&mut *self.live.lock().unwrap());
        *self.aside.lock().unwrap() = Some(live);
        Ok(())
    }

    fn load(&self, input: &mut dyn Read) -> Result<(), String> {
        input
            .read_to_end(&mut self.live.lock().unwrap())
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn migrate(&self) -> Result<(), String> {
        Ok(())
    }

    fn bring_back(&self) -> Result<(), String> {
        if let Some(aside) = self.aside.lock().unwrap().take() {
            *self.live.lock().unwrap() = aside;
        }
        Ok(())
    }

    fn discard_set_aside(&self) -> Result<(), String> {
        self.aside.lock().unwrap().take();
        Ok(())
    }
}

struct World {
    dir: PathBuf,
    database: MemoryDatabase,
    runtime: FakeRuntime,
    health: FakeHealth,
    clock: FakeClock,
}

impl World {
    fn new(dump: &[u8]) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "nemu-archiver-daemon-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("updater")).unwrap();
        std::fs::write(
            updater::installed_release_path(&dir),
            r#"{"channel":"stable","platformVersion":"0.4.10"}"#,
        )
        .unwrap();
        Self {
            dir,
            database: MemoryDatabase {
                live: Mutex::new(dump.to_vec()),
                aside: Mutex::new(None),
            },
            runtime: FakeRuntime::new(),
            health: FakeHealth::healthy(),
            clock: FakeClock::at(1_700_000_000),
        }
    }

    fn host(&self) -> Host<'_> {
        Host {
            controller_dir: &self.dir,
            runtime: &self.runtime,
            database: &self.database,
            health: &self.health,
            clock: &self.clock,
        }
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const IDENTITY: [u8; 32] = [21; 32];

fn key() -> BackupPrivateKey {
    BackupPrivateKey::new([42; 32], 3)
}

fn send(stream: &mut UnixStream, value: Value) {
    let mut line = serde_json::to_vec(&value).unwrap();
    line.push(b'\n');
    stream.write_all(&line).unwrap();
}

fn take_backup(world: &World, request: Value) -> (Vec<String>, Vec<u8>, Value) {
    let (mut core, archiver) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle(archiver, &world.host()).unwrap());
        send(&mut core, request);
        let mut reader = BufReader::new(core.try_clone().unwrap());
        let mut events = Vec::new();
        let mut data = Vec::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 {
                panic!("the Archiver hung up without done");
            }
            let event: Value = serde_json::from_str(&line).unwrap();
            match event["event"].as_str().unwrap_or_default() {
                "data" => data.extend(BASE64.decode(event["bytes"].as_str().unwrap()).unwrap()),
                "done" => return (events, data, event),
                "signArchive" => {
                    let digest = BASE64.decode(event["digest"].as_str().unwrap()).unwrap();
                    let signature =
                        crate::archive::signer(&IDENTITY)(&digest.try_into().unwrap()).unwrap();
                    send(
                        &mut core,
                        json!({ "ack": true, "signature": BASE64.encode(signature) }),
                    );
                }
                name => {
                    events.push(match event["adapter"].as_str() {
                        Some(adapter) => format!("{name} {adapter}"),
                        None => name.to_string(),
                    });
                    send(&mut core, json!({ "ack": true }));
                }
            }
        }
    })
}

fn backup_request(private: &BackupPrivateKey) -> Value {
    json!({
        "op": "backup",
        "publicKey": BASE64.encode(private.public_key().key),
        "keyGeneration": private.generation(),
        "controllerId": "controller-1",
        "identityKey": BASE64.encode(
            ed25519_dalek::SigningKey::from_bytes(&IDENTITY).verifying_key().to_bytes()
        ),
        "output": { "kind": "stream" },
    })
}

fn restore_over_socket(world: &World, archive: &[u8], generation: u32) -> Value {
    let (mut core, archiver) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle(archiver, &world.host()).unwrap());
        let mut writer = core.try_clone().unwrap();
        scope.spawn(move || {
            send(
                &mut writer,
                json!({
                    "op": "restore",
                    "privateKey": BASE64.encode([42u8; 32]),
                    "keyGeneration": generation,
                    "carryOver": "dG9tYnN0b25lcw==",
                    "input": { "kind": "stream" },
                }),
            );
            for piece in archive.chunks(10_000) {
                let line = json!({ "data": BASE64.encode(piece) });
                let mut bytes = serde_json::to_vec(&line).unwrap();
                bytes.push(b'\n');
                if writer.write_all(&bytes).is_err() {
                    return;
                }
            }
            let _ = writer.write_all(b"{\"end\":true}\n");
        });
        let mut reader = BufReader::new(&mut core);
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let answer: Value = serde_json::from_str(&line).unwrap();
            if answer["event"] != "accepted" {
                return answer;
            }
        }
    })
}

#[test]
fn core_takes_a_backup_over_the_socket_and_restores_it() {
    let source = World::new(b"COPY devices FROM stdin;\nlamp\n");
    std::fs::create_dir_all(source.dir.join("zigbee2mqtt")).unwrap();
    std::fs::write(source.dir.join("zigbee2mqtt/database.db"), b"network").unwrap();

    let (events, archive, done) = take_backup(&source, backup_request(&key()));

    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["backup"]["keyGeneration"], 3);
    assert_eq!(done["backup"]["platformVersion"], "0.4.10");
    assert_eq!(done["backup"]["bytes"], archive.len());
    assert_eq!(
        events,
        [
            "blockDeviceManagement",
            "pausingAdapter zigbee",
            "resumedAdapter zigbee"
        ]
    );

    let target = World::new(b"other home");
    let done = restore_over_socket(&target, &archive, 3);

    assert_eq!(done["ok"], true, "{done}");
    assert_eq!(done["restore"]["platformVersion"], "0.4.10");
    assert_eq!(
        *target.database.live.lock().unwrap(),
        b"COPY devices FROM stdin;\nlamp\n"
    );
    assert_eq!(
        std::fs::read(target.dir.join("zigbee2mqtt/database.db")).unwrap(),
        b"network"
    );
}

#[test]
fn a_restore_with_the_wrong_generation_says_so_and_leaves_the_home() {
    let source = World::new(b"dump");
    let (_, archive, _) = take_backup(&source, backup_request(&key()));
    let target = World::new(b"other home");

    let done = restore_over_socket(&target, &archive, 2);

    assert_eq!(done["ok"], false);
    assert_eq!(done["error"]["code"], "wrongKey");
    assert_eq!(*target.database.live.lock().unwrap(), b"other home");
    assert!(target.runtime.log().is_empty());
}

#[test]
fn a_damaged_restore_says_so_and_leaves_the_home() {
    let dump = vec![b'x'; 300_000];
    let source = World::new(&dump);
    let (_, mut archive, _) = take_backup(&source, backup_request(&key()));
    let at = archive.len() - 10;
    archive[at] ^= 0x01;
    let target = World::new(b"other home");

    let done = restore_over_socket(&target, &archive, 3);

    assert_eq!(done["ok"], false, "{done}");
    assert_eq!(done["error"]["code"], "damaged", "{done}");
    assert_eq!(*target.database.live.lock().unwrap(), b"other home");
    assert!(target.runtime.log().is_empty());
}

#[test]
fn a_backup_during_an_update_or_an_os_update_is_skipped_with_its_reason() {
    for (job, code, message) in [
        (HostJob::Update, "updateRunning", "skipped: Update running"),
        (
            HostJob::OsUpdate,
            "osUpdateRunning",
            "skipped: OS update running",
        ),
    ] {
        let world = World::new(b"dump");
        let _held = HostLock::acquire(&world.dir, job).unwrap();

        let (events, data, done) = take_backup(&world, backup_request(&key()));

        assert!(events.is_empty() && data.is_empty());
        assert_eq!(done["ok"], false);
        assert_eq!(done["error"]["code"], code);
        assert_eq!(done["error"]["message"], message);
    }
}

#[test]
fn a_backup_during_a_service_restart_is_refused_with_its_reason() {
    let world = World::new(b"dump");
    let _restart = HostLock::acquire(&world.dir, HostJob::Restart).unwrap();

    let (events, data, done) = take_backup(&world, backup_request(&key()));

    assert!(events.is_empty() && data.is_empty());
    assert_eq!(done["error"]["code"], "busy");
    assert_eq!(
        done["error"]["message"],
        "another backup, restore or Service restart is running"
    );
}

#[test]
fn a_backup_request_cannot_carry_a_private_key() {
    let world = World::new(b"dump");
    let mut request = backup_request(&key());
    request["privateKey"] = json!(BASE64.encode([42u8; 32]));

    let (core, archiver) = UnixStream::pair().unwrap();
    let mut writer = core.try_clone().unwrap();
    send(&mut writer, request);
    handle(archiver, &world.host()).unwrap();
    let mut line = String::new();
    BufReader::new(core).read_line(&mut line).unwrap();
    let answer: Value = serde_json::from_str(&line).unwrap();

    assert_eq!(answer["ok"], false);
    assert_eq!(answer["error"]["code"], "badRequest");
    assert!(world.runtime.log().is_empty());
}

#[test]
fn a_ping_is_answered() {
    let world = World::new(b"");
    let (core, archiver) = UnixStream::pair().unwrap();
    let mut writer = core.try_clone().unwrap();
    send(&mut writer, json!({ "op": "ping" }));
    handle(archiver, &world.host()).unwrap();
    let mut line = String::new();
    BufReader::new(core).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), r#"{"ok":true}"#);
}

fn ask(world: &World, request: Value) -> Value {
    let (core, archiver) = UnixStream::pair().unwrap();
    let mut writer = core.try_clone().unwrap();
    send(&mut writer, request);
    handle(archiver, &world.host()).unwrap();
    let mut line = String::new();
    BufReader::new(core).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

#[test]
fn the_header_names_the_backup_key_and_carries_its_recovery_key_wrap() {
    let world = World::new(b"dump");
    let mut request = backup_request(&key());
    request["recoveryWrap"] = json!(BASE64.encode(b"wrapped to the Recovery Key"));

    let (_, archive, done) = take_backup(&world, request);

    assert_eq!(done["ok"], true, "{done}");
    let (header, _) = crate::archive::read_header(&mut archive.as_slice()).unwrap();
    assert_eq!(header.public_key, BASE64.encode(key().public_key().key));
    assert_eq!(
        header.recovery_wrap.as_deref(),
        Some(BASE64.encode(b"wrapped to the Recovery Key").as_str())
    );

    let (_, archive, _) = take_backup(&world, backup_request(&key()));
    let (header, _) = crate::archive::read_header(&mut archive.as_slice()).unwrap();
    assert_eq!(header.recovery_wrap, None);
}

fn restore_and_hang_up(world: &World, archive: &[u8]) -> (bool, Vec<Value>) {
    use std::sync::atomic::AtomicBool;
    let (core, archiver) = UnixStream::pair().unwrap();
    let sent_all = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let job = scope.spawn(|| {
            let _ = handle(archiver, &world.host());
        });
        let mut writer = core.try_clone().unwrap();
        let sent_all = &sent_all;
        scope.spawn(move || {
            send(
                &mut writer,
                json!({
                    "op": "restore",
                    "privateKey": BASE64.encode([42u8; 32]),
                    "keyGeneration": 3,
                    "input": { "kind": "stream" },
                }),
            );
            for piece in archive.chunks(10_000) {
                let line = json!({ "data": BASE64.encode(piece) });
                let mut bytes = serde_json::to_vec(&line).unwrap();
                bytes.push(b'\n');
                if writer.write_all(&bytes).is_err() {
                    return;
                }
            }
            sent_all.store(true, Ordering::SeqCst);
            let _ = writer.write_all(b"{\"end\":true}\n");
        });
        let mut reader = BufReader::new(core.try_clone().unwrap());
        let mut events = Vec::new();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let first: Value = serde_json::from_str(&line).unwrap();
        let whole = sent_all.load(Ordering::SeqCst);
        events.push(first.clone());
        if first["event"] == "accepted" {
            core.shutdown(std::net::Shutdown::Both).unwrap();
        }
        job.join().unwrap();
        (whole, events)
    })
}

#[test]
fn a_streamed_restore_reads_the_whole_archive_and_says_so_before_core_stops() {
    let source = World::new(b"COPY devices FROM stdin;\nlamp\n");
    std::fs::create_dir_all(source.dir.join("zigbee2mqtt")).unwrap();
    let big: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7 % 251) as u8).collect();
    std::fs::write(source.dir.join("zigbee2mqtt/database.db"), &big).unwrap();
    let (_, archive, _) = take_backup(&source, backup_request(&key()));
    let target = World::new(b"other home");

    let (whole, events) = restore_and_hang_up(&target, &archive);

    assert_eq!(events[0]["event"], "accepted", "{events:?}");
    assert!(
        whole,
        "the Archiver had the whole archive before Core stopped"
    );
    assert_eq!(
        *target.database.live.lock().unwrap(),
        b"COPY devices FROM stdin;\nlamp\n"
    );
    assert_eq!(
        std::fs::read(target.dir.join("zigbee2mqtt/database.db")).unwrap(),
        big
    );
    assert!(!target.dir.join("archiver/incoming-restore").exists());
}

#[test]
fn the_last_restore_outcome_is_kept_for_core_to_read_after_it_restarts() {
    let source = World::new(b"dump");
    let (_, archive, _) = take_backup(&source, backup_request(&key()));
    let target = World::new(b"other home");

    let none = ask(&target, json!({ "op": "lastRestore" }));
    assert_eq!(none, json!({ "ok": true, "restore": null }));

    let refused = restore_over_socket(&target, &archive, 2);
    assert_eq!(refused["error"]["code"], "wrongKey");
    let last = ask(&target, json!({ "op": "lastRestore" }));
    assert_eq!(last["restore"]["state"], "failed", "{last}");
    assert_eq!(last["restore"]["error"]["code"], "wrongKey");
    assert_eq!(last["restore"]["finishedAt"], 1_700_000_000);

    let restored = restore_over_socket(&target, &archive, 3);
    assert_eq!(restored["ok"], true, "{restored}");
    let last = ask(&target, json!({ "op": "lastRestore" }));
    assert_eq!(last["restore"]["state"], "restored", "{last}");
    assert_eq!(last["restore"]["platformVersion"], "0.4.10");
    assert_eq!(last["restore"]["migrated"], false);
    assert_eq!(last["restore"]["carryOver"], "dG9tYnN0b25lcw==");
}

fn fake_upload_url() -> (String, std::thread::JoinHandle<(String, Vec<u8>)>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://{}/api/storage/upload?token=t",
        listener.local_addr().unwrap()
    );
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut head = Vec::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            head.push(line.trim_end().to_string());
        }
        let mut writer = stream;
        if head
            .iter()
            .any(|h| h.eq_ignore_ascii_case("expect: 100-continue"))
        {
            writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").unwrap();
        }
        assert!(
            head.iter()
                .any(|h| h.eq_ignore_ascii_case("transfer-encoding: chunked")),
            "{head:?}"
        );
        let mut body = Vec::new();
        loop {
            let mut size = String::new();
            reader.read_line(&mut size).unwrap();
            let size = usize::from_str_radix(size.trim(), 16).unwrap();
            let mut piece = vec![0; size + 2];
            reader.read_exact(&mut piece).unwrap();
            if size == 0 {
                break;
            }
            body.extend_from_slice(&piece[..size]);
        }
        let answer = r#"{"storageId":"kg2storage"}"#;
        write!(
            writer,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
            answer.len()
        )
        .unwrap();
        (head[0].clone(), body)
    });
    (url, server)
}

#[test]
fn an_uploaded_backup_hands_core_the_receipt_convex_answered_with() {
    let source = World::new(b"COPY devices FROM stdin;\nlamp\n");
    let (url, server) = fake_upload_url();
    let mut request = backup_request(&key());
    request["output"] = json!({ "kind": "upload", "url": url });

    let (_, streamed, done) = take_backup(&source, request);
    let (request_line, uploaded) = server.join().unwrap();

    assert!(streamed.is_empty(), "nothing comes back over the socket");
    assert_eq!(done["ok"], true, "{done}");
    assert!(
        request_line.starts_with("POST /api/storage/upload"),
        "{request_line}"
    );
    assert_eq!(done["backup"]["bytes"], uploaded.len());
    assert_eq!(
        done["backup"]["upload"],
        json!({ "storageId": "kg2storage" })
    );
    let digest = {
        use sha2::Digest;
        BASE64.encode(sha2::Sha256::digest(&uploaded))
    };
    assert_eq!(done["backup"]["sha256"], digest);

    let target = World::new(b"other home");
    let restored = restore_over_socket(&target, &uploaded, 3);
    assert_eq!(restored["ok"], true, "{restored}");
    assert_eq!(
        *target.database.live.lock().unwrap(),
        b"COPY devices FROM stdin;\nlamp\n"
    );
}

#[test]
fn an_upload_stops_once_it_passes_the_size_core_allows() {
    let source = World::new(b"COPY devices FROM stdin;\nlamp\n");
    let never_answers = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/upload", never_answers.local_addr().unwrap());
    let mut request = backup_request(&key());
    request["output"] = json!({ "kind": "upload", "url": url, "maxBytes": 100 });

    let (_, _, done) = take_backup(&source, request);

    assert_eq!(done["ok"], false, "{done}");
    assert_eq!(done["error"]["code"], "tooLarge", "{done}");
}

#[test]
fn a_refused_restore_keeps_the_last_restores_carry_over() {
    let source = World::new(b"dump");
    let (_, archive, _) = take_backup(&source, backup_request(&key()));
    let target = World::new(b"other home");
    let running = json!({ "state": "running", "startedAt": 5, "carryOver": "cnVubmluZw==" });
    std::fs::create_dir_all(target.dir.join("archiver")).unwrap();
    std::fs::write(
        target.dir.join("archiver/last-restore.json"),
        serde_json::to_vec(&running).unwrap(),
    )
    .unwrap();
    for (job, code) in [
        (HostJob::Restore, "busy"),
        (HostJob::OsUpdate, "osUpdateRunning"),
    ] {
        let _held = HostLock::acquire(&target.dir, job).unwrap();

        let refused = restore_over_socket(&target, &archive, 3);

        assert_eq!(refused["error"]["code"], code, "{refused}");
        let last = ask(&target, json!({ "op": "lastRestore" }));
        assert_eq!(last["restore"], running);
    }
}

#[test]
fn a_restore_holds_the_host_while_it_streams_in_until_it_is_dropped_or_stalls() {
    let source = World::new(b"dump");
    let (_, archive, _) = take_backup(&source, backup_request(&key()));
    let piece = json!({ "data": BASE64.encode(&archive[..archive.len() / 2]) });
    for stalls in [false, true] {
        let world = World::new(b"other home");
        let (core, archiver) = UnixStream::pair().unwrap();
        let socket = archiver.try_clone().unwrap();
        std::thread::scope(|scope| {
            let mut core = core;
            scope.spawn(|| handle(archiver, &world.host()));
            send(
                &mut core,
                json!({
                    "op": "restore",
                    "privateKey": BASE64.encode([42u8; 32]),
                    "keyGeneration": 3,
                    "input": { "kind": "stream" },
                }),
            );
            send(&mut core, piece.clone());
            let restoring = HostLockError::Busy(Some(HostJob::Restore));
            until(|| HostLock::look(&world.dir) == Err(restoring.clone()));
            until(|| socket.read_timeout().unwrap().is_some());

            if stalls {
                let soon = Some(Duration::from_millis(50));
                socket.set_read_timeout(soon).unwrap();
                send(&mut core, piece.clone());
            } else {
                core.shutdown(std::net::Shutdown::Write).unwrap();
            }

            until(|| HostLock::look(&world.dir) == Ok(()));
        });
        assert_eq!(*world.database.live.lock().unwrap(), b"other home");
    }
}

fn until(holds: impl Fn() -> bool) {
    for _ in 0..1_000 {
        if holds() {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("it never happens");
}

#[test]
fn a_restore_larger_than_any_backup_is_refused_while_it_streams() {
    let world = World::new(b"home");
    let mut input = &[7u8; 300][..];
    let mut ran = false;

    let result = super::staged(&world.dir, &mut input, 200, |_| {
        ran = true;
        Ok(())
    });

    assert_eq!(
        result,
        Err(crate::restore::RestoreError::Archive(
            crate::archive::ArchiveError::TooLarge(200)
        ))
    );
    assert!(!ran);
    let left = std::fs::read_dir(world.dir.join("archiver"))
        .map(|entries| entries.count())
        .unwrap_or(0);
    assert_eq!(left, 0, "nothing staged is left");
}
