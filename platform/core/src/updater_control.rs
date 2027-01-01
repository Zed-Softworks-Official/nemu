use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use nemu_home::os_update::OsInstallRefusal;
use nemu_home::updater_control::{
    AvailableRelease, ClockSync, ReleaseChannel, ReleaseStatus, SwitchChannelOutcome,
    UPDATER_UNAVAILABLE, UpdaterControl, UpdaterLinkAnswer, ZigbeeCoordinator,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

pub const DEFAULT_UPDATER_SOCKET: &str = "/run/nemu-updater/updater.sock";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
const STATUS_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const MAINTENANCE_TIMEOUT: Duration = Duration::from_secs(2);
const OPEN_LINK_TIMEOUT: Duration = Duration::from_secs(15);
const MAINTENANCE_CACHE: Duration = Duration::from_secs(2);
const CLOCK_SYNC_TIMEOUT: Duration = Duration::from_secs(2);
const ZIGBEE_COORDINATOR_TIMEOUT: Duration = Duration::from_secs(2);
const UPDATE_WINDOW_TIMEOUT: Duration = Duration::from_secs(2);

struct Refused {
    reason: Option<String>,
    message: String,
}

impl From<String> for Refused {
    fn from(message: String) -> Self {
        Self {
            reason: None,
            message,
        }
    }
}

pub struct SocketUpdater {
    socket: PathBuf,
    maintenance: Mutex<Option<(Instant, bool)>>,
}

impl SocketUpdater {
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self {
            socket: socket.into(),
            maintenance: Mutex::new(None),
        }
    }

    fn request(&self, body: Value, timeout: Duration) -> Result<Value, String> {
        self.ask(body, timeout).map_err(|refused| refused.message)
    }

    fn ask(&self, body: Value, timeout: Duration) -> Result<Value, Refused> {
        let call = || -> Result<Value, Refused> {
            let mut stream =
                UnixStream::connect(&self.socket).map_err(|_| UPDATER_UNAVAILABLE.to_string())?;
            stream
                .set_read_timeout(Some(timeout))
                .and_then(|()| stream.set_write_timeout(Some(timeout)))
                .map_err(|error| error.to_string())?;
            let mut line = body.to_string();
            line.push('\n');
            stream
                .write_all(line.as_bytes())
                .map_err(|_| UPDATER_UNAVAILABLE.to_string())?;
            let mut reply = String::new();
            BufReader::new(&stream)
                .read_line(&mut reply)
                .map_err(|error| format!("the Updater did not answer: {error}"))?;
            let value: Value = serde_json::from_str(reply.trim())
                .map_err(|_| "the Updater sent an unreadable answer".to_string())?;
            if value.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(value)
            } else {
                let text = |name: &str| value.get(name).and_then(Value::as_str);
                Err(Refused {
                    reason: text("reason").map(str::to_string),
                    message: text("error")
                        .unwrap_or("the Updater refused the request")
                        .to_string(),
                })
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(call)
            }
            _ => call(),
        }
    }

    fn status_within(&self, op: &str, timeout: Duration) -> Result<ReleaseStatus, String> {
        let value = self.request(json!({ "op": op }), timeout)?;
        let status = value
            .get("status")
            .ok_or_else(|| "the Updater sent no status".to_string())?;
        let flag = |name: &str| status.get(name).and_then(Value::as_bool).unwrap_or(false);
        let text = |name: &str| {
            status
                .get(name)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        Ok(ReleaseStatus {
            platform_version: text("platformVersion"),
            channel: text("channel"),
            newer_release_available: flag("newerReleaseAvailable"),
            available_release: available_release(status),
            maintenance_mode: flag("maintenanceMode"),
            rollback_snapshot_available: flag("rollbackSnapshotAvailable"),
            rollback_stuck: flag("rollbackStuck"),
            update: readable(status, "update"),
            last_update_result: readable(status, "lastUpdateResult"),
            os: readable(status, "os"),
            canary_convex_site_url: readable(status, "canaryConvexSiteUrl"),
        })
    }
}

impl UpdaterControl for SocketUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        self.status_within("status", REQUEST_TIMEOUT)
    }

    fn status_check(&self) -> Result<ReleaseStatus, String> {
        self.status_within("localStatus", STATUS_CHECK_TIMEOUT)
    }

    fn install(&self, platform_version: Option<&str>) -> Result<(), String> {
        let mut body = json!({ "op": "install" });
        if let Some(version) = platform_version {
            body["platformVersion"] = json!(version);
        }
        self.request(body, REQUEST_TIMEOUT).map(|_| ())
    }

    fn rollback(&self) -> Result<(), String> {
        self.request(json!({ "op": "rollback" }), REQUEST_TIMEOUT)
            .map(|_| ())
    }

    fn install_os_release(&self) -> Result<(), OsInstallRefusal> {
        self.ask(json!({ "op": "installOsRelease" }), REQUEST_TIMEOUT)
            .map(drop)
            .map_err(|Refused { reason, message }| {
                OsInstallRefusal::from_updater(reason.as_deref(), message)
            })
    }

    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
        if channel != "stable" && channel != "canary" {
            return Err(format!("unknown Release channel: {channel}"));
        }
        let value = self.request(
            json!({ "op": "switchChannel", "channel": channel }),
            REQUEST_TIMEOUT,
        )?;
        let switch = value.get("switch").cloned().unwrap_or_default();
        Ok(SwitchChannelOutcome {
            channel: switch
                .get("channel")
                .and_then(Value::as_str)
                .unwrap_or(channel)
                .to_string(),
            installed: switch
                .get("installed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    fn maintenance_mode(&self) -> bool {
        let mut cached = self
            .maintenance
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some((at, held)) = *cached
            && at.elapsed() < MAINTENANCE_CACHE
        {
            return held;
        }
        let held = self
            .request(json!({ "op": "maintenance" }), MAINTENANCE_TIMEOUT)
            .ok()
            .and_then(|value| value.get("maintenance").and_then(Value::as_bool))
            .unwrap_or(false);
        *cached = Some((Instant::now(), held));
        held
    }

    fn open_link(&self, client: &str, offer: &str) -> Result<UpdaterLinkAnswer, String> {
        let value = self.request(
            json!({ "op": "openLink", "client": client, "offer": offer }),
            OPEN_LINK_TIMEOUT,
        )?;
        readable(&value, "link").ok_or_else(|| "the Updater sent no link answer".to_string())
    }

    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String> {
        let value = self.request(
            json!({ "op": "canaryConvexSiteUrl", "channel": channel.as_str() }),
            REQUEST_TIMEOUT,
        )?;
        Ok(readable(&value, "canaryConvexSiteUrl"))
    }

    fn clock_sync(&self) -> ClockSync {
        self.request(json!({ "op": "clockSync" }), CLOCK_SYNC_TIMEOUT)
            .ok()
            .and_then(|value| readable(&value, "clockSync"))
            .unwrap_or(ClockSync::Unknown)
    }

    fn zigbee_coordinator(&self) -> Option<ZigbeeCoordinator> {
        self.request(
            json!({ "op": "zigbeeCoordinator" }),
            ZIGBEE_COORDINATOR_TIMEOUT,
        )
        .ok()
        .and_then(|value| readable(&value, "zigbeeCoordinator"))
    }

    fn set_update_window(&self, start: &str, end: &str, timezone: &str) -> Result<(), String> {
        let request = json!({
            "op": "setUpdateWindow", "start": start, "end": end, "timezone": timezone,
        });
        self.request(request, UPDATE_WINDOW_TIMEOUT).map(drop)
    }
}

fn available_release(status: &Value) -> Option<AvailableRelease> {
    readable(status, "availableRelease")
}

fn readable<T: DeserializeOwned>(status: &Value, name: &str) -> Option<T> {
    serde_json::from_value(status.get(name)?.clone()).ok()
}

#[cfg(test)]
mod tests {
    use nemu_home::updater_control::{
        RollbackReason, StepProgress, Update, UpdateKind, UpdateResult, UpdateStep,
    };

    use super::{AvailableRelease, ReleaseChannel, UpdaterControl};

    fn fake_updater_socket(
        replies: Vec<&'static str>,
    ) -> (std::path::PathBuf, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader, Write};
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = std::path::PathBuf::from(format!(
            "/tmp/nemu-core-sock-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("updater.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for reply in replies {
                let (stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                seen.push(line.trim().to_string());
                let mut writer = &stream;
                writer.write_all(format!("{reply}\n").as_bytes()).unwrap();
            }
            let _ = std::fs::remove_dir_all(&dir);
            seen
        });
        (socket, handle)
    }

    #[test]
    fn the_update_window_is_sent_to_the_updater_and_its_refusal_comes_back() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"updateWindow":{"start":"01:00","end":"02:30","timezone":"Asia/Tokyo"}}"#,
            r#"{"ok":false,"error":"unknown request"}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let set = || updater.set_update_window("01:00", "02:30", "Asia/Tokyo");
        assert_eq!(set(), Ok(()));
        assert_eq!(set(), Err("unknown request".to_string()));

        let sent: serde_json::Value = serde_json::from_str(&server.join().unwrap()[0]).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({
                "op": "setUpdateWindow",
                "start": "01:00",
                "end": "02:30",
                "timezone": "Asia/Tokyo",
            })
        );
    }

    #[test]
    fn the_socket_updater_forwards_each_request_and_reads_the_answer() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.1.1","channel":"canary","newerReleaseAvailable":true,"maintenanceMode":false,"rollbackSnapshotAvailable":true,"rollbackStuck":false}}"#,
            r#"{"ok":true,"started":true}"#,
            r#"{"ok":true,"started":true}"#,
            r#"{"ok":false,"error":"no Rollback snapshot"}"#,
            r#"{"ok":true,"switch":{"channel":"stable","installed":true}}"#,
            r#"{"ok":true,"maintenance":true}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let status = updater.status().expect("status");
        assert_eq!(status.platform_version, "0.1.1");
        assert_eq!(status.channel, "canary");
        assert!(status.newer_release_available);
        assert!(status.rollback_snapshot_available);
        updater.install(None).expect("install");
        updater.install(Some("0.1.2")).expect("confirmed install");
        assert_eq!(updater.rollback(), Err("no Rollback snapshot".to_string()));
        let switched = updater.switch_channel("stable").expect("switch");
        assert_eq!(switched.channel, "stable");
        assert!(switched.installed);
        assert!(updater.maintenance_mode());
        assert!(updater.maintenance_mode());

        let seen = server.join().unwrap();
        assert_eq!(
            seen,
            [
                r#"{"op":"status"}"#,
                r#"{"op":"install"}"#,
                r#"{"op":"install","platformVersion":"0.1.2"}"#,
                r#"{"op":"rollback"}"#,
                r#"{"op":"switchChannel","channel":"stable"}"#,
                r#"{"op":"maintenance"}"#,
            ]
        );
    }

    #[test]
    fn an_updater_link_offer_is_passed_on_and_the_updaters_answer_read() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"link":{"answer":"v=0 answer","fingerprint":"sha-256 AB:CD"}}"#,
            r#"{"ok":false,"error":"unknown request"}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let link = updater
            .open_link("access-client-1", "v=0 offer")
            .expect("answered");
        let older = updater.open_link("access-client-1", "v=0 offer");

        assert_eq!(link.answer, "v=0 answer");
        assert_eq!(link.fingerprint, "sha-256 AB:CD");
        assert_eq!(older, Err("unknown request".to_string()));
        assert_eq!(
            server.join().unwrap(),
            [
                r#"{"op":"openLink","client":"access-client-1","offer":"v=0 offer"}"#,
                r#"{"op":"openLink","client":"access-client-1","offer":"v=0 offer"}"#,
            ]
        );
    }

    #[test]
    fn the_status_check_asks_for_the_local_status() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.1.1","channel":"canary"}}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let status = updater.status_check().expect("status check");

        assert_eq!(status.platform_version, "0.1.1");
        assert_eq!(status.channel, "canary");
        assert_eq!(server.join().unwrap(), [r#"{"op":"localStatus"}"#]);
    }

    #[test]
    fn the_status_reads_the_update_and_the_last_update_result() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.4.9","channel":"stable","maintenanceMode":true,"update":{"kind":"install","steps":["preparing","installing","checkingHealth"],"step":"checkingHealth","stepProgress":{"done":12,"total":60},"targetPlatformVersion":"0.4.10","previousPlatformVersion":"0.4.9","startedAt":1764590400,"stuck":false},"lastUpdateResult":{"outcome":"rolledBack","reason":"commitFailed"}}}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let status = updater.status_check().expect("status check");

        assert_eq!(
            status.update,
            Some(Update {
                kind: UpdateKind::Install,
                steps: vec![
                    UpdateStep::Preparing,
                    UpdateStep::Installing,
                    UpdateStep::CheckingHealth
                ],
                step: UpdateStep::CheckingHealth,
                step_progress: StepProgress {
                    done: 12,
                    total: 60
                },
                stuck: false,
                target_platform_version: Some("0.4.10".to_string()),
                previous_platform_version: Some("0.4.9".to_string()),
                reason: None,
            })
        );
        assert_eq!(
            status.last_update_result,
            Some(UpdateResult::RolledBack {
                reason: Some(RollbackReason::CommitFailed)
            })
        );
        server.join().unwrap();
    }

    #[test]
    fn update_fields_an_updater_does_not_send_or_cannot_be_read_are_unknown() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.4.9","channel":"stable"}}"#,
            r#"{"ok":true,"status":{"platformVersion":"0.4.9","channel":"stable","update":null,"lastUpdateResult":null}}"#,
            r#"{"ok":true,"status":{"platformVersion":"0.4.9","channel":"stable","update":{"kind":"sideways"},"lastUpdateResult":{"outcome":"exploded"}}}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        for _ in 0..3 {
            let status = updater.status_check().expect("status check");
            assert_eq!(status.platform_version, "0.4.9");
            assert_eq!(status.update, None);
            assert_eq!(status.last_update_result, None);
        }
        server.join().unwrap();
    }

    #[test]
    fn a_reason_this_core_does_not_know_drops_only_the_reason() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.4.10","channel":"stable","maintenanceMode":true,"update":{"kind":"rollback","steps":["rollingBack","checkingHealth"],"step":"rollingBack","stepProgress":{"done":3,"total":9},"targetPlatformVersion":"0.4.9","previousPlatformVersion":"0.4.10","startedAt":1764590400,"stuck":false,"reason":"solarFlare"},"lastUpdateResult":{"outcome":"rolledBack","reason":"solarFlare"}}}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let status = updater.status_check().expect("status check");

        assert_eq!(
            status.update,
            Some(Update {
                kind: UpdateKind::Rollback,
                steps: vec![UpdateStep::RollingBack, UpdateStep::CheckingHealth],
                step: UpdateStep::RollingBack,
                step_progress: StepProgress { done: 3, total: 9 },
                stuck: false,
                target_platform_version: Some("0.4.9".to_string()),
                previous_platform_version: Some("0.4.10".to_string()),
                reason: None,
            })
        );
        assert_eq!(
            status.last_update_result,
            Some(UpdateResult::RolledBack { reason: None })
        );
        server.join().unwrap();
    }

    #[test]
    fn a_missing_updater_is_unavailable_and_not_in_maintenance() {
        let updater = super::SocketUpdater::new("/nonexistent/nemu-updater.sock");
        assert!(
            updater
                .status()
                .unwrap_err()
                .contains("Re-run the installer")
        );
        assert!(!updater.maintenance_mode());
        assert!(updater.switch_channel("beta").is_err());
    }

    #[test]
    fn the_available_release_is_read_from_the_updater_reply() {
        let reply = |value| super::available_release(&value);
        assert_eq!(
            reply(serde_json::json!({
                "availableRelease": {
                    "platformVersion": "0.4.10",
                    "releaseNotes": "- Faster pairing",
                }
            })),
            Some(AvailableRelease {
                platform_version: "0.4.10".to_string(),
                release_notes: Some("- Faster pairing".to_string()),
            })
        );
        assert_eq!(
            reply(serde_json::json!({
                "availableRelease": { "platformVersion": "0.4.10", "releaseNotes": null }
            })),
            Some(AvailableRelease {
                platform_version: "0.4.10".to_string(),
                release_notes: None,
            })
        );
        assert_eq!(
            reply(serde_json::json!({ "platformVersion": "0.4.9" })),
            None
        );
    }

    #[test]
    fn a_channels_canary_convex_is_asked_for() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"canaryConvexSiteUrl":"https://canary-convex.example.site"}"#,
            r#"{"ok":true,"canaryConvexSiteUrl":null}"#,
            r#"{"ok":false,"error":"the release manifest was rejected"}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        let (stable, canary) = (ReleaseChannel::Stable, ReleaseChannel::Canary);
        assert_eq!(
            updater.canary_convex_site_url(canary),
            Ok(Some("https://canary-convex.example.site".to_string()))
        );
        assert_eq!(updater.canary_convex_site_url(stable), Ok(None));
        assert_eq!(
            updater.canary_convex_site_url(canary),
            Err("the release manifest was rejected".to_string())
        );
        assert_eq!(
            server.join().unwrap(),
            [
                r#"{"op":"canaryConvexSiteUrl","channel":"canary"}"#,
                r#"{"op":"canaryConvexSiteUrl","channel":"stable"}"#,
                r#"{"op":"canaryConvexSiteUrl","channel":"canary"}"#,
            ]
        );
    }

    #[test]
    fn trustworthy_time_follows_the_updaters_clock_sync() {
        use nemu_home::trustworthy_time::TrustworthyTime;

        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"clockSync":"synchronized"}"#,
            r#"{"ok":true,"clockSync":"synchronized"}"#,
            r#"{"ok":true,"clockSync":"notSynchronized"}"#,
            r#"{"ok":true,"clockSync":"synchronized"}"#,
            r#"{"ok":true,"clockSync":"unknown"}"#,
            r#"{"ok":true,"clockSync":"synchronized"}"#,
            r#"{"ok":false,"error":"unknown request"}"#,
            r#"{"ok":true,"clockSync":"synchronized"}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);
        let time = TrustworthyTime::default();
        let mut subscriber = time.subscribe();
        assert!(!time.is_trustworthy());

        let mut check = |expected: bool, changed: bool| {
            assert_eq!(time.check(&updater), expected);
            assert_eq!(time.is_trustworthy(), expected);
            assert_eq!(subscriber.has_changed().unwrap(), changed);
            assert_eq!(*subscriber.borrow_and_update(), expected);
        };
        check(true, true);
        check(true, false);
        check(false, true);
        check(true, true);
        check(false, true);
        check(true, true);
        check(false, true);
        check(true, true);
        assert_eq!(server.join().unwrap(), [r#"{"op":"clockSync"}"#; 8]);
        check(false, true);
    }

    #[test]
    fn the_zigbee_coordinator_is_what_the_updater_says_or_not_known() {
        use nemu_home::updater_control::ZigbeeCoordinator;

        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"zigbeeCoordinator":"found"}"#,
            r#"{"ok":true,"zigbeeCoordinator":"notFound"}"#,
            r#"{"ok":true,"zigbeeCoordinator":"unclear"}"#,
            r#"{"ok":true,"zigbeeCoordinator":null}"#,
            r#"{"ok":false,"error":"unknown request"}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        for expected in [
            Some(ZigbeeCoordinator::Found),
            Some(ZigbeeCoordinator::NotFound),
            Some(ZigbeeCoordinator::Unclear),
            None,
            None,
        ] {
            assert_eq!(updater.zigbee_coordinator(), expected);
        }
        assert_eq!(server.join().unwrap(), [r#"{"op":"zigbeeCoordinator"}"#; 5]);
        assert_eq!(updater.zigbee_coordinator(), None);
    }

    #[test]
    fn the_local_status_carries_the_canary_convex_when_the_updater_sends_one() {
        let (socket, server) = fake_updater_socket(vec![
            r#"{"ok":true,"status":{"platformVersion":"0.4.10-canary.1","channel":"canary","canaryConvexSiteUrl":"https://canary-convex.example.site"}}"#,
            r#"{"ok":true,"status":{"platformVersion":"0.4.9","channel":"stable"}}"#,
        ]);
        let updater = super::SocketUpdater::new(&socket);

        assert_eq!(
            updater
                .status_check()
                .expect("canary")
                .canary_convex_site_url
                .as_deref(),
            Some("https://canary-convex.example.site")
        );
        assert_eq!(
            updater
                .status_check()
                .expect("older")
                .canary_convex_site_url,
            None
        );
        server.join().unwrap();
    }
}
