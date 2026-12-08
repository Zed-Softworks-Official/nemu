use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};

use log_reader::{Followed, LogSource, Recent, Service, handle_connection};
use serde_json::{Value, json};

#[derive(Default)]
struct Recorded {
    service: Option<Service>,
    asked: Mutex<Vec<(Service, Option<u64>, usize)>>,
    live: Live,
}

#[derive(Default, Clone)]
struct Live {
    log: Arc<Mutex<Log>>,
    stopped: Arc<AtomicBool>,
}

#[derive(Default)]
struct Log {
    lines: Vec<String>,
    follower: Option<Sender<String>>,
    written_on_first_read: Option<String>,
}

impl Live {
    fn write(&self, line: &str) {
        let mut log = self.log.lock().unwrap();
        log.lines.push(line.into());
        if let Some(follower) = &log.follower {
            let _ = follower.send(line.into());
        }
    }

    fn end(&self) {
        self.log.lock().unwrap().follower.take();
    }

    fn write_on_first_read(&self, line: &str) {
        self.log.lock().unwrap().written_on_first_read = Some(line.into());
    }

    fn first_read_done(&self) {
        let line = self.log.lock().unwrap().written_on_first_read.take();
        if let Some(line) = line {
            self.write(&line);
        }
    }
}

impl Recorded {
    fn with(service: Service, lines: Vec<String>) -> Self {
        let recorded = Self {
            service: Some(service),
            ..Self::default()
        };
        recorded.live.log.lock().unwrap().lines = lines;
        recorded
    }

    fn fixture(service: Service, file: &str) -> Self {
        let path = format!("{}/tests/fixtures/{file}", env!("CARGO_MANIFEST_DIR"));
        let text = std::fs::read_to_string(path).expect("fixture");
        Self::with(service, text.lines().map(str::to_string).collect())
    }
}

impl LogSource for Recorded {
    type Cursor = usize;

    fn recent(
        &self,
        service: Service,
        since: Option<u64>,
        limit: usize,
    ) -> Result<Recent<usize>, String> {
        self.asked.lock().unwrap().push((service, since, limit));
        let lines = if self.service == Some(service) {
            self.live.log.lock().unwrap().lines.clone()
        } else {
            Vec::new()
        };
        let skip = lines.len().saturating_sub(limit);
        self.live.first_read_done();
        Ok(Recent {
            lines: lines[skip..].to_vec(),
            end: lines.len(),
        })
    }

    fn follow(&self, service: Service, after: usize) -> Result<Followed, String> {
        if self.service != Some(service) {
            return Err(
                "Error response from daemon: topic zigbee2mqtt/Porch light 0x00124b0029a1b2c3"
                    .into(),
            );
        }
        let (follower, lines) = channel();
        let written = {
            let mut log = self.live.log.lock().unwrap();
            log.follower = Some(follower);
            log.lines[after..].to_vec()
        };
        self.live.first_read_done();
        let live = self.live.clone();
        Ok(Followed {
            lines: Box::new(written.into_iter().chain(lines)),
            stop: Box::new(move || {
                live.stopped.store(true, Ordering::SeqCst);
                live.end();
            }),
        })
    }
}

fn request(source: &impl LogSource, request: Value) -> Vec<Value> {
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle_connection(server, source));
        client.write_all(format!("{request}\n").as_bytes()).unwrap();
        BufReader::new(&client)
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect()
    })
}

#[test]
fn an_unknown_service_is_refused() {
    let source = Recorded::default();
    for service in ["relayLink", "wifi", "nemu-core", ""] {
        let replies = request(&source, json!({"op": "snapshot", "service": service}));
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0]["ok"], false);
        assert_eq!(replies[0]["error"], "unknownService");
    }
    assert!(source.asked.lock().unwrap().is_empty());
}

fn numbered(count: usize, width: usize) -> Vec<String> {
    (0..count)
        .map(|n| format!("{n:0width$} INFO steady line"))
        .collect()
}

fn lines_of(reply: &Value) -> Vec<String> {
    reply["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|line| line.as_str().unwrap().to_string())
        .collect()
}

#[test]
fn a_short_log_comes_back_whole() {
    let source = Recorded::with(Service::Updater, numbered(3, 4));
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["ok"], true);
    assert_eq!(replies[0]["truncated"], false);
    assert_eq!(
        lines_of(&replies[0]),
        [
            "0000 INFO steady line",
            "0001 INFO steady line",
            "0002 INFO steady line"
        ]
    );
}

#[test]
fn a_snapshot_keeps_the_most_recent_500_lines() {
    let source = Recorded::with(Service::Updater, numbered(800, 4));
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    let lines = lines_of(&replies[0]);
    assert_eq!(lines.len(), 500);
    assert_eq!(lines[0], "0300 INFO steady line");
    assert_eq!(lines[499], "0799 INFO steady line");
    assert_eq!(replies[0]["truncated"], true);
}

#[test]
fn exactly_500_lines_are_not_truncated() {
    let source = Recorded::with(Service::Updater, numbered(500, 4));
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    assert_eq!(lines_of(&replies[0]).len(), 500);
    assert_eq!(replies[0]["truncated"], false);
}

#[test]
fn a_snapshot_keeps_at_most_256_kb_of_the_most_recent_lines() {
    let line_bytes = 1_000;
    let fit = 256 * 1024 / line_bytes;
    let width = line_bytes - " INFO steady line".len();
    let padded = (0..400)
        .map(|n| format!("{n:>width$} INFO steady line"))
        .collect();
    let source = Recorded::with(Service::Updater, padded);
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    let lines = lines_of(&replies[0]);
    assert_eq!(lines.len(), fit);
    assert!(lines.iter().all(|line| line.len() == line_bytes));
    assert!(lines[fit - 1].ends_with("399 INFO steady line"));
    assert_eq!(replies[0]["truncated"], true);
}

#[test]
fn since_bounds_the_snapshot() {
    let source = Recorded::with(Service::Zigbee, numbered(3, 4));
    request(
        &source,
        json!({"op": "snapshot", "service": "zigbee", "since": 1_764_500_000u64}),
    );
    request(&source, json!({"op": "snapshot", "service": "mqttBroker"}));
    let asked = source.asked.lock().unwrap();
    assert_eq!(asked[0].0, Service::Zigbee);
    assert_eq!(asked[0].1, Some(1_764_500_000));
    assert_eq!(asked[1].0, Service::MqttBroker);
    assert_eq!(asked[1].1, None);
}

#[test]
fn a_malformed_request_is_refused() {
    let source = Recorded::default();
    for line in [
        json!("not an object"),
        json!({"op": "follow", "service": "core"}),
    ] {
        let replies = request(&source, line);
        assert_eq!(replies[0]["ok"], false);
        assert_eq!(replies[0]["error"], "badRequest");
    }
}

fn redacted(service: Service, wire_name: &str, fixture: &str) -> Vec<String> {
    let source = Recorded::fixture(service, fixture);
    let replies = request(&source, json!({"op": "snapshot", "service": wire_name}));
    assert_eq!(replies[0]["ok"], true, "{:?}", replies[0]);
    lines_of(&replies[0])
}

#[test]
fn core_masks_device_identifiers_payloads_and_credentials() {
    assert_eq!(
        redacted(Service::Core, "core", "core.log"),
        [
            "2026-11-30T12:00:00.100000Z  INFO starting nemu-core listen=0.0.0.0:6368 mqtt=mosquitto:1883 bridges=2",
            "2026-11-30T12:00:00.200000Z  INFO database migrations applied; pool ready",
            "2026-11-30T12:00:01.000000Z  INFO removed device missing from bridge/devices protocol=zigbee external_id=[redacted]",
            "2026-11-30T12:00:02.000000Z  WARN mqtt message handling error topic=[redacted] error=invalid payload [payload]",
            "2026-11-30T12:00:03.000000Z  WARN failed to record command publication error=connection refused command_id=[uuid]",
            "2026-11-30T12:00:04.000000Z  WARN initial Convex registration failed; will retry from relay loop error=HTTP 401 token=[redacted]",
            "2026-11-30T12:00:05.000000Z  WARN failed to connect error=postgres://[redacted]@postgres:5432/nemu refused",
            "[redacted line]",
            "2026-11-30T12:00:07.000000Z DEBUG failed to refresh device state protocol=matter topic_id=[redacted] error=timed out",
            "2026-11-30T12:00:08.000000Z  WARN failed to remove Device that left protocol=zigbee external_id=[redacted] error=failed to tombstone Device [uuid]: pool timed out",
            "2026-11-30T12:00:09.000000Z  WARN mqtt message handling error topic=[redacted] error=invalid Capability observations: invalid type: string \"[redacted]\", expected a boolean at line 1 column 20",
            "2026-11-30T12:00:10.000000Z  WARN mqtt message handling error topic=[redacted] error=invalid Capability observations: unknown variant `[redacted]`, expected `[redacted]` or `[redacted]` at line 1 column 15",
            "2026-11-30T12:00:11.000000Z  WARN access client approval sweep failed error=\"[redacted]\"",
        ]
    );
}

#[test]
fn core_lines_lose_their_terminal_colours() {
    let line = "\u{1b}[2m2026-11-30T12:00:01.000000Z\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m removed device \u{1b}[3mexternal_id\u{1b}[0m\u{1b}[2m=\u{1b}[0m0x00124b0029a1b2c3";
    let source = Recorded::with(Service::Core, vec![line.to_string()]);
    let replies = request(&source, json!({"op": "snapshot", "service": "core"}));
    assert_eq!(
        lines_of(&replies[0]),
        ["2026-11-30T12:00:01.000000Z  INFO removed device external_id=[redacted]"]
    );
}

#[test]
fn postgresql_masks_statements_and_row_details() {
    assert_eq!(
        redacted(Service::Postgresql, "postgresql", "postgresql.log"),
        [
            "2026-11-30 12:00:00.000 UTC [1] LOG:  starting PostgreSQL 16.4 on x86_64-pc-linux-musl",
            "2026-11-30 12:00:00.100 UTC [1] LOG:  database system is ready to accept connections",
            "2026-11-30 12:00:01.000 UTC [57] ERROR:  duplicate key value violates unique constraint \"[redacted]\"",
            "2026-11-30 12:00:01.000 UTC [57] DETAIL:  [redacted]",
            "2026-11-30 12:00:01.000 UTC [57] STATEMENT:  [redacted]",
            "[redacted line]",
            "2026-11-30 12:00:02.000 UTC [58] FATAL:  password authentication failed for user \"[redacted]\"",
            "2026-11-30 12:00:03.000 UTC [59] ERROR:  invalid input syntax for type json",
            "2026-11-30 12:00:03.000 UTC [59] CONTEXT:  [redacted]",
            "",
            "PostgreSQL Database directory appears to contain a database; Skipping initialization",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "2026-11-30 12:00:04.000 UTC [60] ERROR:  invalid input syntax for type uuid: \"[redacted]\"",
            "[redacted line]",
        ]
    );
}

#[test]
fn postgresql_first_start_output_comes_back_unchanged() {
    assert_eq!(
        redacted(
            Service::Postgresql,
            "postgresql",
            "postgresql-first-start.log"
        ),
        fixture_lines("postgresql-first-start.log")
    );
}

fn fixture_lines(file: &str) -> Vec<String> {
    let path = format!("{}/tests/fixtures/{file}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect()
}

#[test]
fn the_mqtt_broker_masks_usernames_under_the_shipped_configuration() {
    assert_eq!(
        redacted(Service::MqttBroker, "mqttBroker", "mqtt-broker.log"),
        fixture_lines("mqtt-broker.redacted.log")
    );
}

#[test]
fn the_mqtt_broker_masks_topics_and_usernames_at_every_log_type() {
    assert_eq!(
        redacted(Service::MqttBroker, "mqttBroker", "mqtt-broker-debug.log"),
        fixture_lines("mqtt-broker-debug.redacted.log")
    );
}

#[test]
fn valkey_keeps_its_server_lines_and_hides_its_configuration() {
    let lines = redacted(Service::Valkey, "valkey", "valkey.log");
    assert_eq!(lines, fixture_lines("valkey.redacted.log"));
    assert!(lines.iter().all(|line| !line.contains("s3cretpw")));
}

#[test]
fn valkey_masks_quoted_values_without_pairing_an_apostrophe() {
    let source = Recorded::with(
        Service::Valkey,
        vec![
            "7:M 08 Dec 2026 08:51:08.000 # Can't use 'secret' it's bad".to_string(),
            "7:M 08 Dec 2026 08:51:08.000 # Bad 'secret here".to_string(),
            "7:M 08 Dec 2026 08:51:08.000 # Bad \"secret here".to_string(),
            "7:M 08 Dec 2026 08:51:08.000 # Bad 'pass'word'".to_string(),
        ],
    );
    let replies = request(&source, json!({"op": "snapshot", "service": "valkey"}));
    assert_eq!(
        lines_of(&replies[0]),
        [
            "7:M 08 Dec 2026 08:51:08.000 # Can't use '[redacted]' it's bad",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
        ]
    );
}

#[test]
fn zigbee_masks_device_names_ieee_addresses_and_payloads() {
    assert_eq!(
        redacted(Service::Zigbee, "zigbee", "zigbee.log"),
        [
            "[2026-11-30 12:00:00] info: \tz2m: Starting Zigbee2MQTT version 2.1.3 (commit #abc1234)",
            "[2026-11-30 12:00:01] info: \tz2m: Currently 2 devices are joined.",
            "[2026-11-30 12:00:01] info: \tz2m: [device] ([ieee]): LED1545G12 - IKEA TRADFRI bulb E26/E27 (Router)",
            "[2026-11-30 12:00:02] info: \tz2m:mqtt: MQTT publish: topic 'zigbee2mqtt/[device]', payload [payload]",
            "[2026-11-30 12:00:03] debug: \tz2m: Received MQTT message on 'zigbee2mqtt/[device]' with data [payload]",
            "[2026-11-30 12:00:04] info: \tz2m: Device '[redacted]' joined",
            "[2026-11-30 12:00:05] info: \tz2m: Successfully interviewed '[redacted]', device has successfully been paired",
            "[redacted line]",
            "[2026-11-30 12:00:07] info: \tzh:ember: [STACK STATUS] Network up. eui64 [ieee]",
            "[2026-11-30 12:00:08] info: \tz2m: Coordinator MAC [mac], network_key: [redacted]",
            "[2026-11-30 12:00:09] warning: \tz2m: Failed to ping '[redacted]' (attempt 1/2, ZCL command [ieee]/1 genBasic.read([\"zclVersion\"], [payload]))",
            "Using '/app/data' as data directory",
            "[2026-11-30 12:00:10] info: \tz2m: Starting Zigbee2MQTT version 2.10.1 (commit #94751abaacb66989e688f21d8ac3773cf5d754a9",
            ")",
            "[2026-11-30 12:00:11] info: \tz2m: Coordinator firmware version: ConBee2/RaspBee2, revision 0x26780700",
            "[2026-11-30 12:00:12] info: \tzh:controller: Wrote coordinator backup to '/app/data/coordinator_backup.json'",
            "[2026-11-30 12:00:13] error: \tz2m: Publish '[redacted]' '[redacted]' to '[redacted]' failed: '[redacted]'",
            "[2026-11-30 12:00:14] info: \tz2m: Coordinator firmware version: '[redacted]'",
            "[2026-11-30 12:00:15] info: \tzh:controller: Wrote coordinator backup to '[redacted]'",
            "[redacted line]",
            "[redacted line]",
        ]
    );
}

#[test]
fn zigbee_startup_output_comes_back_unchanged() {
    let path = format!(
        "{}/tests/fixtures/zigbee-startup.log",
        env!("CARGO_MANIFEST_DIR")
    );
    let recorded: Vec<String> = std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(
        redacted(Service::Zigbee, "zigbee", "zigbee-startup.log"),
        recorded
    );
}

#[test]
fn matter_masks_node_ids_device_ids_pairing_discriminators_and_attribute_values() {
    assert_eq!(
        redacted(Service::Matter, "matter", "matter.log"),
        [
            "2026-11-30T12:00:00.000Z INFO matter mqtt connected to 127.0.0.1:1883",
            "2026-11-30T12:00:01.000Z INFO matter commissioned node [node-id]",
            "2026-11-30T12:00:02.000Z WARN matter set on [device] failed: Error: timed out",
            "2026-11-30T12:00:03.000Z ERROR matter handling matter/[device] failed: SyntaxError: Unexpected token",
            "2026-11-30T12:00:04.000Z INFO matter ignored set keys: color_temp, brightness",
            "2026-11-30T12:00:04.500Z WARN matter set for unknown device [device]",
            "2026-11-30 12:00:05.123 INFO   PairedNode           peer@[node-id] Subscription established",
            "2026-11-30 12:00:06.456 DEBUG  InteractionClient    peer@[node-id] attribute 1/onOff/onOff = [redacted]",
            "[redacted line]",
            "2026-10-24T04:02:33.017073Z  INFO nemu_matter::service: commissioning over BLE with home Wi-Fi network=[redacted]",
            "2026-10-24T04:05:00.000000Z  INFO nemu_matter::service: publishing commissioned Matter node node_id=[redacted] devices=1",
            "2026-10-24T04:06:00.000000Z  WARN nemu_matter::service: invoke failed error=operational error: connect to node [node-id] failed: operational error: node forgotten device_id=[redacted] endpoint=3",
            "2026-10-24T04:07:00.000000Z  WARN nemu_matter::service: wildcard read failed error=operational error: connect to node [node-id] failed: driver error: device discovery failed: operational node [node-id] not found via mDNS",
            "2026-11-30T12:01:00.000Z INFO matter archived the Rust adapter's adopted-nodes.json, names.json in rust-adapter-archive; 2 old Device(s) leave the Home",
            "2026-11-30T12:01:00.005Z INFO matter trust store: 0 PAA roots, 0 CD signers; test certificates refused",
            "2026-11-30T12:01:00.010Z INFO matter BLE commissioning on hci0",
            "2026-11-30 12:01:00.050 WARN BasicInformationServer Using development values for some BasicInformation attributes: vendorId: 65521 vendorName: Matter.js Test Vendor productId: 32768 productName: Matter.js Test Product hardwareVersion: 0 softwareVersion: 0",
            "2026-11-30 12:01:00.085 WARN DeviceTypeConformance [nemu-matter] Endpoint nemu-matter violates device type requirements:",
            "  missing RootNode NetworkCommissioning: Mandatory server cluster NetworkCommissioning is missing",
            "2026-11-30T12:01:00.100Z INFO matter mqtt connected to 127.0.0.1:1883",
            "2026-11-30T12:01:00.200Z INFO matter announced 2 Rust-era Device(s) as gone",
            "2026-11-30T12:01:05.000Z INFO matter commissioned node [node-id]",
            "2026-11-30T12:01:06.000Z INFO matter node [node-id] is Reconnecting",
            "2026-11-30T12:01:07.000Z INFO matter node [node-id] is Connected",
            "2026-11-30T12:01:08.000Z INFO matter removed node [node-id] (forgotten)",
            "2026-11-30T12:01:09.000Z INFO matter commissioning over BLE with home Wi-Fi",
            "2026-11-30T12:01:10.000Z INFO matter BLE commission failed; trying on-network: discovery of node with discriminator [redacted] failed: No commissionable device was discovered",
            "2026-11-30T12:01:11.000Z INFO matter on-network commission failed: discovery of node with discriminator [redacted] failed: No commissionable device was discovered",
            "2026-11-30T12:01:11.000Z WARN matter commissioning failed: Put the device back in pairing mode and keep it near the controller.",
            "2026-11-30T12:01:12.000Z INFO matter SIGTERM: stopping",
            "2026-11-30 12:01:12.100 WARN NodeJsDirectoryLock Storage \"nemu-matter\" was not closed before process exit; removing orphaned lock. Please close any opened storage during shutdown.",
            "2026-11-30 12:01:20.000 FATAL Unhandled Unhandled error detected: [address-in-use] Cannot bind {::}:5540 because port is already in use",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "    at Socket.handleBindError (file:///app/node_modules/.pnpm/@matter+nodejs@0.18.0/node_modules/@matter/nodejs/dist/esm/net/NodeJsUdpSocket.js:93:19)",
            "    at Socket.emit (node:events:514:20)",
            "    at node:dgram:417:14",
            "    at process.processTicksAndRejections (node:internal/process/task_queues:91:21)",
            "Node.js v22.22.0",
            "[redacted line]",
            "[redacted line]",
            "2026-11-30 12:01:21.000 ERROR Unhandled Cannot bind [payload]:5540 because port is already in use",
            "2026-11-30T12:01:30.000Z WARN matter publish [device]/observations failed: Error: connection closed",
            "2026-11-30T12:01:31.000Z WARN matter clear [device]/capabilities failed: Error: connection closed",
            "2026-11-30T12:01:32.000Z WARN matter skipped a meter observation for [device]: the clock is unavailable",
            "2026-11-30T12:01:33.000Z WARN matter publish [device] failed: Error: connection closed",
            "2026-11-30T12:01:34.000Z ERROR matter not publishing [device]/observations: payload fails the protocol schema: [",
            "2026-11-30T12:01:35.000Z WARN matter publish bridge/state failed: Error: connection closed",
        ]
    );
}

#[test]
fn the_updater_masks_tokens_passwords_and_keys() {
    assert_eq!(
        redacted(Service::Updater, "updater", "updater.log"),
        [
            "2026-11-30T12:00:00+0000 nemu-controller updater[812]: updater: listening on /opt/nemu/run/updater.sock",
            "2026-11-30T12:00:05+0000 nemu-controller updater[812]: updater: install failed: could not download https://releases.example/manifest.json?token=[redacted]&arch=arm64",
            "2026-11-30T12:00:06+0000 nemu-controller updater[812]: updater: hourly check failed: registry login: password: [redacted]",
            "2026-11-30T12:00:07+0000 nemu-controller updater[812]: updater: pull failed: Authorization: [redacted]",
            "[redacted line]",
        ]
    );
}

#[test]
fn a_snapshot_that_starts_inside_a_private_key_masks_its_body_lines() {
    let source = Recorded::with(
        Service::Updater,
        vec![
            "2026-11-30T12:00:09+0000 nemu-controller updater[812]: MC4CAQAwBQYDK2VwBCIEIHN5bnRoZXRpYyBrZXkgYm9keSBmb3IgYSB0ZXN0".to_string(),
            "2026-11-30T12:00:10+0000 nemu-controller updater[812]: updater: pulled ghcr.io/nemu/core@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
        ],
    );
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    assert_eq!(
        lines_of(&replies[0]),
        [
            "[redacted line]",
            "2026-11-30T12:00:10+0000 nemu-controller updater[812]: updater: pulled ghcr.io/nemu/core@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        ]
    );
}

#[test]
fn the_log_reader_masks_its_own_credentials() {
    assert_eq!(
        redacted(Service::LogReader, "logReader", "log-reader.log"),
        [
            "2026-11-30T12:00:00+0000 nemu-controller log-reader[901]: log-reader: listening on /opt/nemu/run/logs.sock",
            "2026-11-30T12:00:01+0000 nemu-controller log-reader[901]: log-reader: docker compose logs failed: api_key=[redacted] unauthorized",
        ]
    );
}

fn reply(reader: &mut impl BufRead) -> Value {
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

#[test]
fn a_tail_sends_the_snapshot_then_new_redacted_lines_until_the_client_closes() {
    let source = Recorded::fixture(Service::Zigbee, "zigbee.log");
    let live = source.live.clone();
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        let handler = scope.spawn(|| handle_connection(server, &source));
        client
            .write_all(b"{\"op\":\"tail\",\"service\":\"zigbee\"}\n")
            .unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());

        let snapshot = reply(&mut reader);
        assert_eq!(snapshot["ok"], true);
        assert_eq!(snapshot["truncated"], false);
        assert_eq!(lines_of(&snapshot).len(), 21);

        live.write("[2026-11-30 12:01:00] info: \tz2m: Device 'Porch light' left the network");
        live.write("[2026-11-30 12:01:01] info: \tz2m:mqtt: MQTT publish: topic 'zigbee2mqtt/Porch light', payload '{\"state\":\"OFF\"}'");
        assert_eq!(
            reply(&mut reader),
            json!({"line": "[2026-11-30 12:01:00] info: \tz2m: Device '[redacted]' left the network"})
        );
        assert_eq!(
            reply(&mut reader),
            json!({"line": "[2026-11-30 12:01:01] info: \tz2m:mqtt: MQTT publish: topic 'zigbee2mqtt/[device]', payload [payload]"})
        );

        drop(reader);
        drop(client);
        handler.join().unwrap();
    });
    assert!(live.stopped.load(Ordering::SeqCst));
}

#[test]
fn a_tail_ends_when_the_service_log_ends() {
    let source = Recorded::with(Service::Updater, numbered(2, 4));
    let live = source.live.clone();
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle_connection(server, &source));
        client
            .write_all(b"{\"op\":\"tail\",\"service\":\"updater\"}\n")
            .unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        assert_eq!(lines_of(&reply(&mut reader)).len(), 2);
        live.write("0002 INFO steady line");
        live.end();
        let rest: Vec<String> = reader.lines().map(Result::unwrap).collect();
        assert_eq!(rest, [r#"{"line":"0002 INFO steady line"}"#]);
    });
}

#[test]
fn a_line_written_as_a_tail_starts_arrives_once() {
    let source = Recorded::with(Service::Updater, numbered(2, 4));
    let live = source.live.clone();
    live.write_on_first_read("0002 INFO steady line");
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle_connection(server, &source));
        client
            .write_all(b"{\"op\":\"tail\",\"service\":\"updater\"}\n")
            .unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        let mut seen = lines_of(&reply(&mut reader));
        live.write("0003 INFO steady line");
        live.end();
        seen.extend(reader.lines().map(|line| {
            let appended: Value = serde_json::from_str(&line.unwrap()).unwrap();
            appended["line"].as_str().unwrap().to_string()
        }));
        assert_eq!(seen, numbered(4, 4));
    });
}

#[test]
fn a_tail_of_an_unreadable_log_reports_the_source_unavailable_without_its_output() {
    let source = Recorded::default();
    let replies = request(&source, json!({"op": "tail", "service": "matter"}));
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["ok"], false);
    assert_eq!(replies[0]["error"], "sourceUnavailable");
    assert_eq!(
        replies[0]["message"],
        "Docker or journald could not read this Service log."
    );
}

#[test]
fn a_tail_of_an_unknown_service_is_refused() {
    let replies = request(
        &Recorded::default(),
        json!({"op": "tail", "service": "convexLink"}),
    );
    assert_eq!(replies[0]["error"], "unknownService");
}

#[test]
fn the_socket_serves_each_connection_and_only_its_owner_can_open_it() {
    let dir = std::env::temp_dir().join(format!(
        "nemu-log-reader-sock-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let socket = dir.join("run/logs.sock");
    // SAFETY: `getuid` takes no arguments and cannot fail.
    let uid = unsafe { libc::getuid() };
    let listener = log_reader::bind(&socket, uid).expect("bind");
    let source = Arc::new(Recorded::with(Service::Updater, numbered(2, 4)));
    std::thread::spawn(move || log_reader::serve(listener, source));

    for _ in 0..2 {
        let mut stream = UnixStream::connect(&socket).expect("connect");
        stream
            .write_all(b"{\"op\":\"snapshot\",\"service\":\"updater\"}\n")
            .unwrap();
        let replies: Vec<String> = BufReader::new(&stream)
            .lines()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            replies,
            [
                r#"{"ok":true,"lines":["0000 INFO steady line","0001 INFO steady line"],"truncated":false}"#
            ]
        );
    }

    let mode = std::fs::metadata(&socket).unwrap();
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&mode.permissions()) & 0o777,
        0o600
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn matter_masks_setup_passcodes_and_pairing_codes() {
    let source = Recorded::with(
        Service::Matter,
        [
            "2026-11-30T12:02:00.000Z INFO matter commissioning with passcode=20202021",
            "2026-11-30T12:02:01.000Z INFO matter commissioning with setup code: 34970112332",
            "2026-11-30T12:02:02.000Z INFO matter commissioning with pairingCode 3497-011-2332",
            "2026-11-30T12:02:03.000Z INFO matter scanned MT:Y.K9042C00KA0648G00",
        ]
        .map(str::to_string)
        .to_vec(),
    );
    let replies = request(&source, json!({"op": "snapshot", "service": "matter"}));

    assert_eq!(
        lines_of(&replies[0]),
        [
            "2026-11-30T12:02:00.000Z INFO matter commissioning with passcode=[redacted]",
            "2026-11-30T12:02:01.000Z INFO matter commissioning with setup code: [redacted]",
            "2026-11-30T12:02:02.000Z INFO matter commissioning with pairingCode [redacted]",
            "2026-11-30T12:02:03.000Z INFO matter scanned [redacted]",
        ]
    );
}

fn journal(lines: &[&str]) -> Vec<String> {
    lines
        .iter()
        .map(|line| format!("2026-11-30T12:00:00+0000 nemu-controller updater[812]: {line}"))
        .collect()
}

#[test]
fn a_private_key_is_masked_from_its_begin_marker_to_its_end_marker() {
    let source = Recorded::with(
        Service::Updater,
        journal(&[
            "updater: read key",
            "-----BEGIN EC PRIVATE KEY-----",
            "MHcCAQEEIBvSyntheticSyntheticSyntheticSyntheticoAoGCCqGSM49",
            "AwEHoUQDQgAESyntheticSyntheticSyntheticSynthetic==",
            "-----END EC PRIVATE KEY-----",
            "updater: key loaded",
        ]),
    );
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    let redacted = "[redacted line]";
    assert_eq!(
        lines_of(&replies[0]),
        [
            "2026-11-30T12:00:00+0000 nemu-controller updater[812]: updater: read key",
            redacted,
            redacted,
            redacted,
            redacted,
            "2026-11-30T12:00:00+0000 nemu-controller updater[812]: updater: key loaded",
        ]
    );
}

#[test]
fn a_snapshot_that_starts_inside_a_private_key_masks_up_to_its_end_marker() {
    let mut lines = journal(&["MHcCAQEEIBvSyntheticSyntheticSyntheticSyntheticoAoGCCqGSM49"]);
    lines.extend(journal(&[
        "-----END PRIVATE KEY-----",
        "updater: key loaded",
    ]));
    let source = Recorded::with(Service::Updater, lines);
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    assert_eq!(
        lines_of(&replies[0]),
        [
            "[redacted line]",
            "[redacted line]",
            "2026-11-30T12:00:00+0000 nemu-controller updater[812]: updater: key loaded",
        ]
    );
}

#[test]
fn a_private_key_that_begins_in_a_tail_snapshot_stays_masked_in_appended_lines() {
    let source = Recorded::with(Service::Core, vec!["-----BEGIN PRIVATE KEY-----".into()]);
    let live = source.live.clone();
    let (mut client, server) = UnixStream::pair().unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| handle_connection(server, &source));
        client
            .write_all(b"{\"op\":\"tail\",\"service\":\"core\"}\n")
            .unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        assert_eq!(lines_of(&reply(&mut reader)), ["[redacted line]"]);
        live.write("MC4CAQAwBQYDK2VwBCIEISyntheticSyntheticSynthetic");
        live.write("-----END PRIVATE KEY-----");
        live.write("2026-11-30T12:00:08.000000Z  INFO key loaded");
        live.end();
        let rest: Vec<String> = reader.lines().map(Result::unwrap).collect();
        assert_eq!(
            rest,
            [
                r#"{"line":"[redacted line]"}"#,
                r#"{"line":"[redacted line]"}"#,
                r#"{"line":"2026-11-30T12:00:08.000000Z  INFO key loaded"}"#,
            ]
        );
    });
}

fn snapshot_of(service: Service, wire_name: &str, lines: &[&str]) -> Vec<String> {
    let source = Recorded::with(service, lines.iter().map(ToString::to_string).collect());
    let replies = request(&source, json!({"op": "snapshot", "service": wire_name}));
    lines_of(&replies[0])
}

#[test]
fn the_mqtt_broker_redacts_every_line_it_does_not_know() {
    assert_eq!(
        snapshot_of(
            Service::MqttBroker,
            "mqttBroker",
            &[
                "1796102659: client-unsub plainname",
                "1796102659: \tplainname",
                "1796102659: client-unsub 0 plainname",
                "1796102659: Received UNSUBSCRIBE from client-unsub",
                "1796102659: \tplainname",
                "1796102659: client-other plainname",
                "1796102659: Sending UNSUBACK to client-unsub",
                "1796102659: client-unsub plainname",
                "1796102660: Error: Unable to open log file /tmp/plainname.",
                "1796102660: Client client-pub disconnected. plainname",
                "1796102660: New client connected from ::1:59000 as client pub (p4, c1, k60).",
                "plainname",
            ],
        ),
        [
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "1796102659: Received UNSUBSCRIBE from client-unsub",
            "1796102659: \t[topic]",
            "[redacted line]",
            "1796102659: Sending UNSUBACK to client-unsub",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
            "[redacted line]",
        ]
    );
}

#[test]
fn zigbee_masks_a_device_name_that_holds_an_apostrophe() {
    assert_eq!(
        snapshot_of(
            Service::Zigbee,
            "zigbee",
            &[
                "[2026-11-30 12:02:00] info: \tz2m: Device 'Sam's lamp' joined",
                "[2026-11-30 12:02:01] info: \tz2m: Device 'Kids' lamp' joined",
            ],
        ),
        [
            "[2026-11-30 12:02:00] info: \tz2m: Device '[redacted]' joined",
            "[redacted line]",
        ]
    );
}

#[test]
fn core_masks_every_field_it_does_not_know_to_be_safe() {
    assert_eq!(
        snapshot_of(
            Service::Core,
            "core",
            &[
                "2026-11-30T12:03:00.000000Z  WARN renamed device protocol=zigbee name=Porch light error=timed out",
                "2026-11-30T12:03:01.000000Z  INFO room changed room=\"Sam's room\" devices=2",
            ],
        ),
        [
            "2026-11-30T12:03:00.000000Z  WARN renamed device protocol=zigbee name=[redacted] error=timed out",
            "2026-11-30T12:03:01.000000Z  INFO room changed room=[redacted] devices=2",
        ]
    );
}

#[test]
fn core_masks_a_line_that_continues_a_message_but_keeps_a_panic_header() {
    assert_eq!(
        snapshot_of(
            Service::Core,
            "core",
            &[
                "thread 'tokio-runtime-worker' panicked at home/src/devices.rs:120:9:",
                "device Porch light has no endpoint",
                "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
            ],
        ),
        [
            "thread 'tokio-runtime-worker' panicked at home/src/devices.rs:120:9:",
            "[redacted line]",
            "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
        ]
    );
}

#[test]
fn a_bare_hex_secret_is_redacted_but_digests_and_commit_hashes_are_kept() {
    let source = Recorded::with(
        Service::Updater,
        vec![
            "2026-11-30T12:00:11+0000 nemu-controller updater[812]: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".to_string(),
            "2026-11-30T12:00:12+0000 nemu-controller updater[812]: updater: pulled ghcr.io/nemu/core@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
            "2026-11-30T12:00:13+0000 nemu-controller updater[812]: updater: Release built from 0123456789abcdef0123456789abcdef01234567".to_string(),
        ],
    );
    let replies = request(&source, json!({"op": "snapshot", "service": "updater"}));
    assert_eq!(
        lines_of(&replies[0]),
        [
            "[redacted line]",
            "2026-11-30T12:00:12+0000 nemu-controller updater[812]: updater: pulled ghcr.io/nemu/core@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "2026-11-30T12:00:13+0000 nemu-controller updater[812]: updater: Release built from 0123456789abcdef0123456789abcdef01234567",
        ]
    );
}
