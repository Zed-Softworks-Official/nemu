//! NEM-460: while the Archiver takes a Home backup, Core refuses Device
//! management and holds Commands to a paused adapter until it resumes, or
//! fails them as `dispatch_expired` when the pause outlasts their dispatch
//! window (NEM-474).
//!
//! The Archiver is faked: it reports the steps a real backup reports, in
//! the order the test lets it. The Owner request that starts a backup comes
//! with NEM-146, so the tests start one through the domain.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use nemu_home::archiver_control::{
    ArchiverControl, ArchiverError, BackupDestination, BackupEvents, BackupPrivateKey,
    BackupSummary, LastRestore, RestoreArchive, RestoreEvents, RestoreSummary, take_backup,
};
use nemu_home::backup_key::BackupKeyHeader;
use nemu_home::devices::{Device, DeviceType, Protocol};
use nemu_home::test_support::RecordingPublisher;
use serde_json::{Value, json};
use uuid::Uuid;

use super::fixture::{Client, Home, code};
use super::system_status_tests::{Household, household};

enum Step {
    /// The Archiver has copied the paused adapter's store and resumes it.
    Resume,
    /// The archive is written.
    Finish,
    /// The backup fails after pausing.
    Fail,
}

/// A backup that blocks Device management, pauses Zigbee, and then waits
/// for the test at each step.
struct ScriptedArchiver {
    steps: Mutex<Receiver<Step>>,
}

impl ScriptedArchiver {
    fn new() -> (Self, Sender<Step>) {
        let (send, steps) = channel();
        (
            Self {
                steps: Mutex::new(steps),
            },
            send,
        )
    }

    fn next(&self) -> Step {
        self.steps.lock().unwrap().recv().unwrap_or(Step::Fail)
    }
}

impl ArchiverControl for ScriptedArchiver {
    fn backup(
        &self,
        key: &BackupKeyHeader,
        _destination: &BackupDestination,
        events: &mut dyn BackupEvents,
    ) -> Result<BackupSummary, ArchiverError> {
        events.block_device_management();
        events.pausing_adapter(Protocol::Zigbee);
        let mut step = self.next();
        if matches!(step, Step::Resume) {
            events.resumed_adapter(Protocol::Zigbee);
            step = self.next();
        }
        match step {
            Step::Finish => {
                events.data(b"archive").map_err(ArchiverError::Failed)?;
                Ok(BackupSummary {
                    bytes: 7,
                    created_at: 1_700_000_000,
                    key_generation: key.generation,
                    platform_version: "0.4.10".into(),
                    upload: None,
                })
            }
            _ => Err(ArchiverError::Failed("the disk is full".into())),
        }
    }

    fn restore(
        &self,
        _key: BackupPrivateKey,
        _archive: RestoreArchive,
        _carry_over: &[u8],
        _events: &mut dyn RestoreEvents,
    ) -> Result<RestoreSummary, ArchiverError> {
        Err(ArchiverError::Failed("not in these tests".into()))
    }

    fn last_restore(&self) -> Result<Option<LastRestore>, ArchiverError> {
        Ok(None)
    }
    fn answers(&self) -> bool {
        true
    }
}

struct Backing {
    home: Home,
    owner: Client,
    member: Client,
    publisher: Arc<RecordingPublisher>,
    steps: Sender<Step>,
    lamp: Device,
    plug: Device,
}

async fn backing() -> Backing {
    let Household {
        mut home,
        owner,
        member,
        ..
    } = household().await;
    let publisher = Arc::new(RecordingPublisher::default());
    let (archiver, steps) = ScriptedArchiver::new();
    home.state.commands = publisher.clone();
    home.state.archiver = Arc::new(archiver);
    let home = home.rebuilt();
    let lamp = device(&home, Protocol::Zigbee, DeviceType::Light).await;
    let plug = device(&home, Protocol::Matter, DeviceType::Switch).await;
    Backing {
        home,
        owner,
        member,
        publisher,
        steps,
        lamp,
        plug,
    }
}

async fn device(home: &Home, protocol: Protocol, kind: DeviceType) -> Device {
    let external_id = Uuid::new_v4().to_string();
    let device = home
        .state
        .registry
        .upsert_from_join(
            &home.state,
            protocol,
            &external_id,
            &external_id,
            Some(kind),
            None,
        )
        .await
        .unwrap();
    home.state.state_cache.set_online(device.id, true);
    device
}

impl Backing {
    async fn backup(&self) -> Result<BackupSummary, ArchiverError> {
        let key = BackupKeyHeader {
            controller_id: super::fixture::CONTROLLER_ID.into(),
            identity_key: [3; 32],
            generation: 2,
            public_key: [9; 32],
            recovery_wrap: None,
        };
        take_backup(
            &self.home.state,
            key,
            BackupDestination::Stream,
            Box::new(|_| Ok(())),
        )
        .await
    }

    /// Waits until the fake Archiver has paused Zigbee.
    async fn until_paused(&self) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !self.home.state.backup_activity.paused(Protocol::Zigbee) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the backup paused Zigbee");
    }

    fn step(&self, step: Step) {
        self.steps.send(step).unwrap();
    }

    async fn command(&self, client: &Client, device: &Device) -> Value {
        self.home
            .ask(
                client,
                json!({
                    "type": "command",
                    "deviceId": device.id,
                    "payload": { "state": "ON" },
                }),
            )
            .await
    }

    fn published_to(&self, device: &Device) -> usize {
        self.publisher
            .published()
            .iter()
            .filter(|command| command.topic_id == nemu_home::devices::device_topic_id(device))
            .count()
    }

    /// The Device-management requests a Member can make, and Core's codes.
    async fn device_management(&self) -> Vec<(&'static str, String)> {
        let requests = [
            (
                "renameDevice",
                json!({ "type": "renameDevice", "deviceId": self.plug.id, "name": "Kettle" }),
            ),
            (
                "patchOutlet",
                json!({
                    "type": "patchOutlet",
                    "deviceId": self.plug.id,
                    "outletId": "l1",
                    "name": "Left",
                }),
            ),
            (
                "removeDevice",
                json!({ "type": "removeDevice", "deviceId": self.plug.id }),
            ),
            (
                "commissionMatter",
                json!({ "type": "commissionMatter", "code": "34970112332" }),
            ),
            ("permitJoin", json!({ "type": "permitJoin", "seconds": 60 })),
        ];
        let mut codes = Vec::new();
        for (name, request) in requests {
            let reply = self.home.ask(&self.member, request).await;
            codes.push((name, code(&reply).to_string()));
        }
        codes
    }
}

fn all_refused(codes: &[(&'static str, String)]) -> bool {
    codes.iter().all(|(_, code)| code == "backup_running")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn device_management_is_refused_while_a_backup_runs_and_commands_are_not() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backing = backing().await;

    let script = async {
        backing.until_paused().await;
        let during = backing.device_management().await;
        let closing = backing
            .home
            .ask(
                &backing.member,
                json!({ "type": "permitJoin", "seconds": 0 }),
            )
            .await;
        let command = backing.command(&backing.owner, &backing.plug).await;
        backing.step(Step::Resume);
        backing.step(Step::Finish);
        (during, closing, command)
    };
    let (summary, (during, closing, command)) = tokio::join!(backing.backup(), script);

    assert_eq!(summary.unwrap().key_generation, 2);
    assert!(all_refused(&during), "{during:?}");
    assert_ne!(
        code(&closing),
        "backup_running",
        "closing the network: {closing}"
    );
    assert_eq!(command["ok"], true, "a Matter Command: {command}");
    assert_eq!(backing.published_to(&backing.plug), 1);

    let after = backing
        .home
        .ask(
            &backing.member,
            json!({ "type": "renameDevice", "deviceId": backing.plug.id, "name": "Kettle" }),
        )
        .await;
    assert_ne!(code(&after), "backup_running", "{after}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_command_to_a_paused_adapter_completes_after_it_resumes() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backing = backing().await;

    let script = async {
        backing.until_paused().await;
        let command = backing.command(&backing.owner, &backing.lamp);
        let resume = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let while_paused = backing.published_to(&backing.lamp);
            backing.step(Step::Resume);
            while_paused
        };
        let (reply, while_paused) = tokio::join!(command, resume);
        backing.step(Step::Finish);
        (reply, while_paused)
    };
    let (summary, (reply, while_paused)) = tokio::join!(backing.backup(), script);

    summary.unwrap();
    assert_eq!(while_paused, 0, "held while Zigbee is paused");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(backing.published_to(&backing.lamp), 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_failed_backup_releases_device_management_and_paused_adapters() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let backing = backing().await;

    let script = async {
        backing.until_paused().await;
        backing.step(Step::Fail);
    };
    let (summary, ()) = tokio::join!(backing.backup(), script);

    assert_eq!(summary.unwrap_err().code(), "backup_failed");
    assert!(!backing.home.state.backup_activity.paused(Protocol::Zigbee));
    let codes = backing.device_management().await;
    assert!(
        codes.iter().all(|(_, code)| code != "backup_running"),
        "{codes:?}"
    );
    let reply = backing.command(&backing.owner, &backing.lamp).await;
    assert_eq!(reply["ok"], true, "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_command_expires_when_its_adapter_stays_paused_past_its_dispatch_window() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut backing = backing().await;
    // A short dispatch window, so the test needn't wait the usual one out.
    // Paused Tokio time can't stand in: the backup runs on a blocking thread.
    backing.home.state.command_dispatch_window = chrono::Duration::milliseconds(300);
    backing.home = backing.home.rebuilt();

    let script = async {
        backing.until_paused().await;
        let reply = backing.command(&backing.owner, &backing.lamp).await;
        let while_paused = backing.published_to(&backing.lamp);
        backing.step(Step::Resume);
        backing.step(Step::Finish);
        (reply, while_paused)
    };
    let (summary, (reply, while_paused)) = tokio::join!(backing.backup(), script);

    summary.unwrap();
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(code(&reply), "dispatch_expired", "{reply}");
    assert_eq!(while_paused, 0, "never sent while Zigbee is paused");
    assert_eq!(
        backing.published_to(&backing.lamp),
        0,
        "not sent once Zigbee resumes"
    );
}
