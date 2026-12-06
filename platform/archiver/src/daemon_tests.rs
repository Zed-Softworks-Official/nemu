use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};
use updater::fakes::{FakeClock, FakeHealth, FakeRuntime};
use updater::{HostJob, HostLock};

use super::handle;
use crate::database::Database;
use crate::host::Host;
use crate::keys::BackupPrivateKey;

/// A database held in memory: its dump is its bytes.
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

fn key() -> BackupPrivateKey {
    BackupPrivateKey::new([42; 32], 3)
}

fn send(stream: &mut UnixStream, value: Value) {
    let mut line = serde_json::to_vec(&value).unwrap();
    line.push(b'\n');
    stream.write_all(&line).unwrap();
}

/// Plays Core for one backup: acks each event and gathers the data.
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
        let mut line = String::new();
        BufReader::new(&mut core).read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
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
fn a_backup_during_an_update_is_skipped_with_its_reason() {
    let world = World::new(b"dump");
    let _update = HostLock::acquire(&world.dir, HostJob::Update).unwrap();

    let (events, data, done) = take_backup(&world, backup_request(&key()));

    assert!(events.is_empty() && data.is_empty());
    assert_eq!(done["ok"], false);
    assert_eq!(done["error"]["code"], "updateRunning");
    assert_eq!(done["error"]["message"], "skipped: Update running");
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
