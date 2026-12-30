use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use updater::fakes::{FakeClock, FakeHealth, FakeRuntime};
use updater::{HostJob, HostLock};

use crate::archive::{ArchiveError, read_header};
use crate::backup::{BackupError, BackupRequest, BackupSummary, backup};
use crate::database::{Database, Postgres};
use crate::host::{CoreLink, Host};
use crate::keys::BackupPrivateKey;
use crate::restore::{RestoreError, RestoreRequest, restore};
use crate::stores::Adapter;

const INSTALLED: &str = "0.4.10";
const LATEST_MIGRATION: &str = "2026-12-05-00041008-0000_automation_trigger_marks";

struct TestHome {
    dir: PathBuf,
    name: String,
    url: String,
    database: Postgres,
    runtime: FakeRuntime,
    health: FakeHealth,
    clock: FakeClock,
}

impl TestHome {
    fn empty(label: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("archiver_{label}_{}_{n}", std::process::id());
        let server = server_url();
        admin(&server, &format!("DROP DATABASE IF EXISTS \"{name}\""));
        admin(
            &server,
            &format!("DROP DATABASE IF EXISTS \"{name}_before_restore\""),
        );
        admin(&server, &format!("CREATE DATABASE \"{name}\""));
        let url = with_database(&server, &name);
        let database = Postgres::at_url(&url).expect("database url");
        database.migrate().expect("migrate");
        let dir = std::env::temp_dir().join(format!("nemu-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("updater")).unwrap();
        install_release(&dir, INSTALLED);
        Self {
            dir,
            name,
            url,
            database,
            runtime: FakeRuntime::new(),
            health: FakeHealth::healthy(),
            clock: FakeClock::at(1_700_000_000),
        }
    }

    fn populated(label: &str, seed: u8) -> Self {
        let home = Self::empty(label);
        psql(&home.url, &populate_sql(seed));
        write(&home.dir, "identity/controller.key", &[seed; 32], 0o600);
        write(
            &home.dir,
            "zigbee2mqtt/configuration.yaml",
            b"permit_join: false\n",
            0o644,
        );
        write(
            &home.dir,
            "zigbee2mqtt/database.db",
            &vec![seed; 200_000],
            0o644,
        );
        write(
            &home.dir,
            "zigbee2mqtt/coordinator_backup.json",
            b"{\"pan_id\":6754}",
            0o644,
        );
        write(
            &home.dir,
            "volumes/matter/fabric/0.json",
            b"{\"fabricId\":1}",
            0o600,
        );
        write(&home.dir, "mosquitto/data/mosquitto.db", b"retained", 0o644);
        std::os::unix::fs::symlink("database.db", home.dir.join("zigbee2mqtt/current.db")).unwrap();
        home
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

    fn back_up(&self, key: &BackupPrivateKey, core: &mut FakeCore) -> (Vec<u8>, BackupSummary) {
        let mut archive = Vec::new();
        let summary = backup(
            &self.host(),
            &BackupRequest {
                key: key.public_key(),
                controller_id: "controller-1".to_string(),
                identity_key: identity_key(),
                recovery_wrap: None,
            },
            core,
            &mut archive,
            crate::backup::SIZE_CAP,
        )
        .expect("backup");
        (archive, summary)
    }

    fn restore_from(&self, archive: &[u8], key: &BackupPrivateKey) -> Result<bool, RestoreError> {
        restore(
            &self.host(),
            RestoreRequest {
                key: BackupPrivateKey::new(key_bytes(key), key.generation()),
            },
            &mut std::io::Cursor::new(archive),
        )
        .map(|summary| summary.migrated)
    }

    fn contents(&self) -> (BTreeMap<String, String>, BTreeMap<String, Vec<u8>>) {
        (fingerprint(&self.url), files(&self.dir))
    }
}

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        let server = server_url();
        for name in [self.name.clone(), format!("{}_before_restore", self.name)] {
            let _ = Command::new("psql")
                .args([&server, "-X", "-q", "-c"])
                .arg(format!("DROP DATABASE IF EXISTS \"{name}\" WITH (FORCE)"))
                .output();
        }
    }
}

#[derive(Clone, Default)]
struct FakeCore {
    events: Arc<Mutex<Vec<String>>>,
}

impl FakeCore {
    fn watching(runtime: &FakeRuntime) -> Self {
        let core = Self::default();
        let events = Arc::clone(&core.events);
        runtime.on_pause(move |service| events.lock().unwrap().push(format!("paused {service}")));
        core
    }

    fn events(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }

    fn note(&self, event: String) {
        self.events.lock().unwrap().push(event);
    }
}

impl CoreLink for FakeCore {
    fn block_device_management(&mut self) -> Result<(), String> {
        self.note("block device management".to_string());
        Ok(())
    }

    fn pausing_adapter(&mut self, adapter: Adapter) -> Result<(), String> {
        self.note(format!("pausing {adapter:?}"));
        Ok(())
    }

    fn resumed_adapter(&mut self, adapter: Adapter) -> Result<(), String> {
        self.note(format!("resumed {adapter:?}"));
        Ok(())
    }

    fn sign_archive(&mut self, digest: &[u8; 32]) -> Result<[u8; 64], String> {
        crate::archive::signer(&IDENTITY)(digest)
    }
}

const IDENTITY: [u8; 32] = [21; 32];

fn identity_key() -> [u8; 32] {
    ed25519_dalek::SigningKey::from_bytes(&IDENTITY)
        .verifying_key()
        .to_bytes()
}

fn owner_key() -> BackupPrivateKey {
    BackupPrivateKey::new([42; 32], 3)
}

fn key_bytes(_key: &BackupPrivateKey) -> [u8; 32] {
    [42; 32]
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_restored_onto_an_empty_home_gives_the_same_home() {
    let source = TestHome::populated("round_source", 1);
    let target = TestHome::empty("round_target");
    let key = owner_key();
    let mut core = FakeCore::watching(&source.runtime);
    let files_before = files(&source.dir);

    let (archive, summary) = source.back_up(&key, &mut core);

    assert_eq!(summary.key_generation, 3);
    assert_eq!(summary.platform_version, INSTALLED);
    assert_eq!(summary.bytes, archive.len() as u64);
    let (header, _) = read_header(&mut archive.as_slice()).unwrap();
    assert_eq!(header.controller_id, "controller-1");
    assert_eq!(header.release.platform_version, INSTALLED);
    assert!(
        !archive.windows(8).any(|window| window == b"Kitchen-"),
        "no plaintext row in the archive"
    );
    assert_eq!(
        without_lock(files(&source.dir)),
        without_lock(files_before),
        "the backup wrote nothing to disk"
    );
    assert_eq!(
        core.events(),
        [
            "block device management",
            "pausing Zigbee",
            "paused zigbee2mqtt",
            "resumed Zigbee",
            "pausing Matter",
            "paused nemu-matter",
            "resumed Matter",
            "paused mosquitto",
        ]
    );
    assert!(source.runtime.paused().is_empty(), "every service resumed");

    assert!(!target.restore_from(&archive, &key).expect("restore"));

    assert_same(&target.contents(), &source.contents(), "round trip");
    assert!(!updater::maintenance_mode(&target.dir));
    assert!(target.runtime.stopped().is_empty(), "the Home runs again");
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_while_an_update_holds_the_host_is_skipped() {
    let home = TestHome::populated("locked", 1);
    let mut core = FakeCore::watching(&home.runtime);
    let update = HostLock::acquire(&home.dir, HostJob::Update).unwrap();

    let result = backup(
        &home.host(),
        &BackupRequest {
            key: owner_key().public_key(),
            controller_id: "controller-1".to_string(),
            identity_key: identity_key(),
            recovery_wrap: None,
        },
        &mut core,
        &mut Vec::new(),
        crate::backup::SIZE_CAP,
    );

    assert_eq!(result, Err(BackupError::UpdateRunning));
    assert_eq!(result.unwrap_err().to_string(), "skipped: Update running");
    assert!(core.events().is_empty());
    assert!(home.runtime.log().is_empty());
    drop(update);
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_past_the_size_cap_fails_and_resumes_every_adapter() {
    let home = TestHome::populated("cap", 1);
    let mut core = FakeCore::watching(&home.runtime);

    let result = backup(
        &home.host(),
        &BackupRequest {
            key: owner_key().public_key(),
            controller_id: "controller-1".to_string(),
            identity_key: identity_key(),
            recovery_wrap: None,
        },
        &mut core,
        &mut Vec::new(),
        120_000,
    );

    assert_eq!(result, Err(BackupError::TooLarge(120_000)));
    assert!(home.runtime.paused().is_empty());
    let events = core.events();
    assert_eq!(
        events.iter().filter(|e| e.starts_with("pausing")).count(),
        events.iter().filter(|e| e.starts_with("resumed")).count()
    );
    HostLock::try_acquire(&home.dir, HostJob::Backup).expect("the lock is released");
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_that_fails_partway_leaves_the_previous_home_running() {
    let source = TestHome::populated("fail_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());

    type Failure = fn(&TestHome, &[u8]) -> Vec<u8>;
    let failures: [(&str, Failure); 2] = [
        ("recreate", |home, archive| {
            home.runtime.fail_next("recreate");
            archive.to_vec()
        }),
        ("gate", |home, archive| {
            home.health.set_healthy(false);
            archive.to_vec()
        }),
    ];
    for (label, fail) in failures {
        let target = TestHome::populated(&format!("fail_target_{label}"), 2);
        let previous = target.contents();
        let archive = fail(&target, &archive);

        let result = target.restore_from(&archive, &key);

        assert!(
            matches!(result, Err(RestoreError::RolledBack(_))),
            "{label}: {result:?}"
        );
        target.health.set_healthy(true);
        assert_same(&target.contents(), &previous, label);
        assert!(!updater::maintenance_mode(&target.dir), "{label}");
        assert!(target.runtime.stopped().is_empty(), "{label}: Home running");
        assert!(
            !target.dir.join("archiver").exists()
                || fs::read_dir(target.dir.join("archiver")).unwrap().count() == 0,
            "{label}: nothing set aside is left"
        );
        assert!(
            !target
                .restore_from(&archive_ok(&source, &key), &key)
                .is_err()
        );
    }
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_damaged_archive_is_refused_before_the_home_stops() {
    let source = TestHome::populated("damaged_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());

    type Damage = fn(&[u8]) -> Vec<u8>;
    let damages: [(&str, Damage, ArchiveError); 3] = [
        (
            "flipped tail",
            |archive| {
                let mut damaged = archive.to_vec();
                let at = damaged.len() - 100;
                damaged[at] ^= 0x01;
                damaged
            },
            ArchiveError::Corrupt,
        ),
        (
            "truncated",
            |archive| archive[..archive.len() - 20_000].to_vec(),
            ArchiveError::Truncated,
        ),
        (
            "trailing data",
            |archive| [archive, b"more"].concat(),
            ArchiveError::Corrupt,
        ),
    ];
    for (label, damage, expected) in damages {
        let target = TestHome::populated(&format!("damaged_target_{}", label.replace(' ', "_")), 2);
        let previous = target.contents();

        let result = target.restore_from(&damage(&archive), &key);

        assert_eq!(result, Err(RestoreError::Archive(expected)), "{label}");
        assert!(
            target.runtime.log().is_empty(),
            "{label}: nothing was stopped"
        );
        assert!(!updater::maintenance_mode(&target.dir), "{label}");
        assert_same(&target.contents(), &previous, label);
    }
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_that_cannot_roll_back_is_rolled_back_when_the_archiver_next_starts() {
    let source = TestHome::populated("crash_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::populated("crash_target", 2);
    let previous = target.contents();
    target.runtime.fail_next("recreate");
    target.runtime.fail_next("recreate");

    let result = target.restore_from(&archive, &key);

    assert!(
        matches!(result, Err(RestoreError::RollbackFailed(_))),
        "{result:?}"
    );
    assert!(
        updater::maintenance_mode(&target.dir),
        "Maintenance mode stays"
    );

    crate::restore::recover_interrupted_restore(&target.host()).expect("recover");

    assert_same(&target.contents(), &previous, "recovered");
    assert!(!updater::maintenance_mode(&target.dir));
    assert!(target.runtime.stopped().is_empty());
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_gives_the_mqtt_users_new_passwords_that_the_mqtt_services_start_with() {
    let source = TestHome::populated("mqtt_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::populated("mqtt_target", 2);
    let before = "POSTGRES_PASSWORD=pg\nMQTT_CORE_PASSWORD=old-core\nMQTT_ZIGBEE2MQTT_PASSWORD=old-zigbee\nMQTT_MATTER_PASSWORD=old-matter\n";
    write(&target.dir, ".env", before.as_bytes(), 0o600);

    target.restore_from(&archive, &key).expect("restore");

    let env = fs::read_to_string(target.dir.join(".env")).unwrap();
    assert!(env.starts_with("POSTGRES_PASSWORD=pg\n"), "{env}");
    for key in updater::MQTT_PASSWORDS {
        let password = env
            .lines()
            .find_map(|line| line.strip_prefix(&format!("{key}=")))
            .unwrap_or_else(|| panic!("no {key}: {env}"));
        assert_eq!(password.len(), 48, "{key} was not renewed: {env}");
        assert!(!before.contains(password), "{key} kept its password");
    }
    let restarts: Vec<String> = target
        .runtime
        .log()
        .into_iter()
        .filter(|call| call.starts_with("recreate") || call.starts_with("start"))
        .collect();
    assert_eq!(
        restarts,
        updater::MQTT_SERVICES.map(|service| format!("recreate {service}")),
        "every MQTT service starts with the new passwords"
    );
    assert!(target.runtime.stopped().is_empty(), "the Home runs again");
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_leaves_the_zigbee_mqtt_login_out() {
    let source = TestHome::populated("z2m_login_source", 1);
    write(
        &source.dir,
        "zigbee2mqtt/configuration.yaml",
        b"mqtt:\n  base_topic: zigbee2mqtt\n  user: zigbee2mqtt\n  password: not-a-real-password\nserial:\n  port: /dev/ttyACM0\n",
        0o644,
    );
    write(
        &source.dir,
        "zigbee2mqtt/configuration_backup_v1.yaml",
        b"mqtt:\n  password: not-a-real-password\n",
        0o644,
    );
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::empty("z2m_login_target");

    target.restore_from(&archive, &key).expect("restore");

    assert_eq!(
        fs::read_to_string(target.dir.join("zigbee2mqtt/configuration.yaml")).unwrap(),
        "mqtt:\n  base_topic: zigbee2mqtt\nserial:\n  port: /dev/ttyACM0\n"
    );
    assert_eq!(
        fs::read_to_string(target.dir.join("zigbee2mqtt/configuration_backup_v1.yaml")).unwrap(),
        "mqtt:\n"
    );
    assert_eq!(
        fs::read_to_string(source.dir.join("zigbee2mqtt/configuration.yaml")).unwrap(),
        "mqtt:\n  base_topic: zigbee2mqtt\n  user: zigbee2mqtt\n  password: not-a-real-password\nserial:\n  port: /dev/ttyACM0\n",
        "the Home keeps its own"
    );
}

fn archive_ok(source: &TestHome, key: &BackupPrivateKey) -> Vec<u8> {
    source.back_up(key, &mut FakeCore::default()).0
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_from_an_older_release_is_migrated_forward() {
    let source = TestHome::populated("older_source", 1);
    install_release(&source.dir, "0.4.9");
    psql(
        &source.url,
        &format!(
            "{}\nDELETE FROM __diesel_schema_migrations WHERE version = '{}';",
            fs::read_to_string(migration_dir().join(LATEST_MIGRATION).join("down.sql")).unwrap(),
            LATEST_MIGRATION.split('_').next().unwrap().replace('-', "")
        ),
    );
    let key = owner_key();
    let (archive, summary) = source.back_up(&key, &mut FakeCore::default());
    assert_eq!(summary.platform_version, "0.4.9");
    let target = TestHome::empty("older_target");

    assert!(target.restore_from(&archive, &key).expect("restore"));

    let tables = fingerprint(&target.url);
    assert!(tables.contains_key("automation_trigger_marks"));
    assert_eq!(psql(&target.url, "SELECT count(*) FROM automations"), "1");
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_backup_from_a_newer_release_is_refused_naming_it() {
    let source = TestHome::populated("newer_source", 1);
    install_release(&source.dir, "0.5.0");
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::populated("newer_target", 2);
    let previous = target.contents();

    let result = target.restore_from(&archive, &key);

    assert_eq!(
        result,
        Err(RestoreError::NewerRelease {
            platform_version: "0.5.0".to_string()
        })
    );
    assert_same(&target.contents(), &previous, "newer");
    assert!(target.runtime.log().is_empty(), "nothing was stopped");
    assert!(!updater::maintenance_mode(&target.dir));
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_wrong_key_is_refused_before_the_home_stops() {
    let source = TestHome::populated("wrong_source", 1);
    let (archive, _) = source.back_up(&owner_key(), &mut FakeCore::default());
    let target = TestHome::populated("wrong_target", 2);

    let result = restore(
        &target.host(),
        RestoreRequest {
            key: BackupPrivateKey::new([7; 32], 3),
        },
        &mut std::io::Cursor::new(archive),
    );

    assert_eq!(result, Err(RestoreError::Archive(ArchiveError::WrongKey)));
    assert!(target.runtime.log().is_empty());
}

type Contents = (BTreeMap<String, String>, BTreeMap<String, Vec<u8>>);

fn assert_same(actual: &Contents, expected: &Contents, label: &str) {
    let mut differences = Vec::new();
    for key in actual.0.keys().chain(expected.0.keys()) {
        if actual.0.get(key) != expected.0.get(key) {
            differences.push(format!("table {key}"));
        }
    }
    for key in actual.1.keys().chain(expected.1.keys()) {
        if actual.1.get(key) != expected.1.get(key) {
            let show = |value: Option<&Vec<u8>>| {
                value.map(|bytes| {
                    String::from_utf8_lossy(&bytes[..bytes.len().min(40)]).into_owned()
                })
            };
            differences.push(format!(
                "file {key}: {:?} != {:?}",
                show(actual.1.get(key)),
                show(expected.1.get(key))
            ));
        }
    }
    differences.dedup();
    assert!(differences.is_empty(), "{label}: {differences:#?}");
}

fn install_release(dir: &Path, version: &str) {
    fs::write(
        updater::installed_release_path(dir),
        format!("{{\"channel\":\"stable\",\"platformVersion\":\"{version}\"}}"),
    )
    .unwrap();
}

fn write(dir: &Path, path: &str, bytes: &[u8], mode: u32) {
    let path = dir.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, bytes).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
}

fn files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut found = BTreeMap::new();
    for store in crate::stores::STORES {
        collect(dir, &dir.join(store.dir), &mut found);
    }
    collect(dir, &dir.join("updater"), &mut found);
    found.remove(updater::HOST_LOCK_FILE);
    found
}

fn collect(root: &Path, path: &Path, found: &mut BTreeMap<String, Vec<u8>>) {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    let name = path
        .strip_prefix(root)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    if meta.file_type().is_symlink() {
        let target = fs::read_link(path).unwrap();
        found.insert(name, format!("link {}", target.display()).into_bytes());
    } else if meta.is_dir() {
        found.insert(name, format!("dir {:o}", meta.mode()).into_bytes());
        for entry in fs::read_dir(path).unwrap() {
            collect(root, &entry.unwrap().path(), found);
        }
    } else {
        let mut bytes = format!("file {:o} ", meta.mode()).into_bytes();
        bytes.extend(fs::read(path).unwrap());
        found.insert(name, bytes);
    }
}

fn without_lock(mut files: BTreeMap<String, Vec<u8>>) -> BTreeMap<String, Vec<u8>> {
    files.remove(updater::HOST_LOCK_FILE);
    files
}

fn migration_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../db/migrations")
}

fn server_url() -> String {
    let url = std::env::var("CAPABILITY_TEST_DATABASE_URL")
        .expect("CAPABILITY_TEST_DATABASE_URL must name the isolated test database");
    with_database(&url, "postgres")
}

fn with_database(url: &str, database: &str) -> String {
    let (base, _) = url.rsplit_once('/').expect("database url");
    format!("{base}/{database}")
}

fn admin(server: &str, sql: &str) {
    psql(server, sql);
}

fn psql(url: &str, sql: &str) -> String {
    let output = Command::new("psql")
        .args([
            url,
            "-X",
            "-q",
            "-t",
            "-A",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            sql,
        ])
        .output()
        .expect("psql");
    assert!(
        output.status.success(),
        "psql failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn fingerprint(url: &str) -> BTreeMap<String, String> {
    let tables = psql(
        url,
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
    );
    tables
        .lines()
        .map(|table| {
            let hash = psql(
                url,
                &format!(
                    "SELECT md5(coalesce(string_agg(row_text, '|' ORDER BY row_text), '')) \
                     FROM (SELECT t::text AS row_text FROM \"{table}\" t) rows"
                ),
            );
            (table.to_string(), hash)
        })
        .collect()
}

fn populate_sql(seed: u8) -> String {
    let id = |n: u8| format!("'00000000-0000-4000-8000-0000000000{seed:01x}{n:01x}'");
    format!(
        "
INSERT INTO rooms (id, name, sort_order, created_at)
  VALUES ({room}, 'Kitchen-{seed}', 1, '2026-11-01T10:00:00Z');
INSERT INTO devices (id, external_id, friendly_name, device_type, model, created_at,
    updated_at, room_id, enabled, last_seen, protocol)
  VALUES ({device}, '0x00158d0001{seed:02x}', 'Lamp {seed}', 'light', 'LED1545G12',
    '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z', {room}, true, '2026-11-02T10:00:00Z',
    'zigbee');
INSERT INTO device_tombstones (device_id, protocol, external_id, friendly_name, device_type,
    model, room_id, component_rooms, removed_at)
  VALUES ({tomb}, 'zigbee', '0xdead{seed:02x}', 'Old plug', 'switch', NULL, NULL, '{{}}',
    '2026-11-03T10:00:00Z');
INSERT INTO members (id, user_id, email, display_name, role, status, created_at)
  VALUES ({member}, 'user_{seed}', 'owner{seed}@example.com', 'Owner {seed}', 'owner',
    'active', '2026-11-01T10:00:00Z');
INSERT INTO access_clients (id, member_id, label, signing_key, encryption_key, created_at,
    last_seen_at)
  VALUES ({client}, {member}, 'Phone {seed}', decode(repeat('{seed:02x}', 32), 'hex'),
    decode(repeat('b{seed:01x}', 32), 'hex'),
    '2026-11-01T10:00:00Z', NULL);
INSERT INTO access_client_tombstones (access_client_id, signing_key, encryption_key, revoked_at)
  VALUES ({revoked}, decode(repeat('0a', 32), 'hex'), decode(repeat('0c', 32), 'hex'),
    '2026-11-04T10:00:00Z');
INSERT INTO automations (id, name, enabled, needs_attention, created_by_account,
    created_by_name, last_edited_by_account, last_edited_by_name, created_at, updated_at,
    triggers, conditions, actions)
  VALUES ({automation}, 'Evening {seed}', true, NULL, 'user_{seed}', 'Owner', NULL, NULL,
    '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z', '[]', '[]', '[]');
INSERT INTO settings (key, value) VALUES ('controller_identity_test_{seed}', '{{\"value\":\"key-{seed}\"}}')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO home_location (singleton, latitude, longitude, updated_at)
  VALUES (true, 51.5{seed}, -0.1{seed}, '2026-11-01T10:00:00Z')
  ON CONFLICT (singleton) DO UPDATE SET latitude = EXCLUDED.latitude;
INSERT INTO capability_identities (id, protocol, device_external_id, component_path, kind,
    physical_scope_kind, physical_scope_component_id, tombstoned_at, created_at, updated_at)
  VALUES ({capability}, 'zigbee', '0x00158d0001{seed:02x}', ARRAY[]::text[], 'power',
    'device', '', NULL, '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z');
INSERT INTO capability_observations (observation_id, capability_id, kind, unit, value, scale,
    constraint_revision_id, schema_version, time_trust, observed_at, received_at, reset)
  VALUES ('obs-{seed}', {capability}, 'power', 'W', 1{seed}5, 0, 'rev-1', 1, 'trustworthy',
    now() - interval '1 hour', now() - interval '1 hour', NULL);
",
        room = id(1),
        device = id(2),
        tomb = id(3),
        member = id(4),
        client = id(5),
        revoked = id(6),
        automation = id(7),
        capability = id(8),
    )
}

struct FailingBringBack<'a> {
    inner: &'a Postgres,
    fail: std::sync::atomic::AtomicBool,
}

impl Database for FailingBringBack<'_> {
    fn dump(&self, out: &mut dyn std::io::Write) -> Result<(), String> {
        self.inner.dump(out)
    }
    fn set_aside(&self) -> Result<(), String> {
        self.inner.set_aside()
    }
    fn load(&self, input: &mut dyn std::io::Read) -> Result<(), String> {
        self.inner.load(input)
    }
    fn migrate(&self) -> Result<(), String> {
        self.inner.migrate()
    }
    fn bring_back(&self) -> Result<(), String> {
        if self.fail.swap(false, Ordering::SeqCst) {
            return Err("the database did not come back".to_string());
        }
        self.inner.bring_back()
    }
    fn discard_set_aside(&self) -> Result<(), String> {
        self.inner.discard_set_aside()
    }
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_retried_rollback_keeps_the_stores_it_already_brought_back() {
    let source = TestHome::populated("retry_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::populated("retry_target", 2);
    let previous = target.contents();
    target.runtime.fail_next("recreate");
    let database = FailingBringBack {
        inner: &target.database,
        fail: std::sync::atomic::AtomicBool::new(true),
    };
    let host = Host {
        database: &database,
        ..target.host()
    };

    let result = restore(
        &host,
        RestoreRequest {
            key: BackupPrivateKey::new(key_bytes(&key), key.generation()),
        },
        &mut std::io::Cursor::new(archive),
    );

    assert!(
        matches!(result, Err(RestoreError::RollbackFailed(_))),
        "{result:?}"
    );
    crate::restore::recover_interrupted_restore(&target.host()).expect("recover");

    assert_same(&target.contents(), &previous, "retried rollback");
    assert!(!updater::maintenance_mode(&target.dir));
    assert!(target.runtime.stopped().is_empty());
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_that_cannot_keep_its_journal_changes_nothing() {
    let source = TestHome::populated("journal_source", 1);
    let key = owner_key();
    let (archive, _) = source.back_up(&key, &mut FakeCore::default());
    let target = TestHome::populated("journal_target", 2);
    let previous = target.contents();
    fs::create_dir_all(target.dir.join("archiver/restore-journal.next/blocked")).unwrap();

    let result = target.restore_from(&archive, &key);

    assert!(result.is_err(), "{result:?}");
    assert!(!updater::maintenance_mode(&target.dir));
    assert!(target.runtime.log().is_empty(), "nothing was stopped");
    assert_same(&target.contents(), &previous, "journal");
}

fn forged(
    key: &BackupPrivateKey,
    dump: &str,
    entries: impl FnOnce(&mut crate::payload::PayloadWriter<&mut Vec<u8>>),
) -> Vec<u8> {
    use std::io::Write;
    let mut plain = Vec::new();
    let mut payload = crate::payload::PayloadWriter::new(&mut plain);
    let mut data = payload.dump(crate::backup::DATABASE_ENTRY).unwrap();
    data.write_all(dump.as_bytes()).unwrap();
    data.end().unwrap();
    entries(&mut payload);
    payload.finish().unwrap();
    let mut archive = Vec::new();
    let mut writer = crate::archive::ArchiveWriter::start(
        &mut archive,
        crate::archive::HeaderFields {
            release: crate::archive::ArchiveRelease {
                platform_version: INSTALLED.to_string(),
                services: Vec::new(),
            },
            created_at: 1_700_000_000,
            controller_id: "controller-1".to_string(),
            identity_key: identity_key(),
            recovery_wrap: None,
        },
        &key.public_key(),
        u64::MAX,
    )
    .unwrap();
    writer.write_all(&plain).unwrap();
    writer
        .finish(&mut crate::archive::signer(&IDENTITY))
        .unwrap();
    archive
}

fn owner(mode: u32) -> crate::payload::Owner {
    crate::payload::Owner {
        mode,
        uid: 0,
        gid: 0,
    }
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_never_writes_through_a_link_in_the_archive() {
    let target = TestHome::populated("link_target", 2);
    let previous = target.contents();
    let outside = target.dir.with_extension("outside");
    fs::create_dir_all(&outside).unwrap();
    let key = owner_key();
    let archive = forged(&key, "SELECT 1;\n", |payload| {
        payload.dir("matter", owner(0o755)).unwrap();
        payload
            .link("matter/escape", &outside.to_string_lossy())
            .unwrap();
        payload
            .file("matter/escape/planted", owner(0o644), &mut &b"evil"[..])
            .unwrap();
    });

    let result = target.restore_from(&archive, &key);

    assert!(
        matches!(result, Err(RestoreError::RolledBack(_))),
        "{result:?}"
    );
    assert!(!outside.join("planted").exists(), "nothing written outside");
    assert_same(&target.contents(), &previous, "link");
    fs::remove_dir_all(&outside).unwrap();
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restore_runs_no_psql_command_from_the_dump() {
    let target = TestHome::populated("meta_target", 2);
    let previous = target.contents();
    let marker = target.dir.with_extension("ran");
    let key = owner_key();
    let archive = forged(
        &key,
        &format!("SELECT 1;\n\\! touch {}\nSELECT 2;\n", marker.display()),
        |_| {},
    );

    let result = target.restore_from(&archive, &key);

    assert!(
        matches!(result, Err(RestoreError::RolledBack(_))),
        "{result:?}"
    );
    assert!(!marker.exists(), "the shell command never ran");
    assert_same(&target.contents(), &previous, "meta-command");
}

#[test]
#[ignore = "needs CAPABILITY_TEST_DATABASE_URL"]
fn a_restored_file_loses_setuid_setgid_and_sticky_bits() {
    use std::os::unix::fs::PermissionsExt;
    let target = TestHome::empty("setuid_target");
    let key = owner_key();
    let archive = forged(&key, "SELECT 1;\n", |payload| {
        payload.dir("zigbee2mqtt", owner(0o1777)).unwrap();
        payload
            .file("zigbee2mqtt/run", owner(0o6755), &mut &b"#!/bin/sh\n"[..])
            .unwrap();
    });

    target.restore_from(&archive, &key).expect("restore");

    let mode = |path: &str| {
        fs::metadata(target.dir.join(path))
            .unwrap()
            .permissions()
            .mode()
            & 0o7777
    };
    assert_eq!(mode("zigbee2mqtt/run"), 0o755);
    assert_eq!(mode("zigbee2mqtt"), 0o777);
}
