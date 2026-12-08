use serde_json::{Value, json};
use uuid::Uuid;

use super::{Client, Home};
use nemu_home::test_support;

struct MeteredDevice {
    device_id: Uuid,
    imported: Uuid,
    exported: Uuid,
    power: Uuid,
    voltage: Uuid,
    outlet_power: Uuid,
    outlet_imported: Uuid,
}

impl MeteredDevice {
    async fn seed(home: &Home) -> Self {
        let device = Self {
            device_id: Uuid::new_v4(),
            imported: Uuid::new_v4(),
            exported: Uuid::new_v4(),
            power: Uuid::new_v4(),
            voltage: Uuid::new_v4(),
            outlet_power: Uuid::new_v4(),
            outlet_imported: Uuid::new_v4(),
        };
        let MeteredDevice {
            device_id,
            imported,
            exported,
            power,
            voltage,
            outlet_power,
            outlet_imported,
        } = device;
        let external_id = format!("meter-{}", device_id.simple());
        let pool = &home.state().home.db;
        test_support::clear_home_timezone_and_location(pool).await;
        test_support::execute_sql(
            pool,
            format!(
                "INSERT INTO devices (id, external_id, friendly_name, device_type, protocol)
                 VALUES ('{device_id}', '{external_id}', 'Meter', 'meter', 'zigbee');

                 INSERT INTO capability_identities (
                     id, protocol, device_external_id, component_path, kind,
                     physical_scope_kind, physical_scope_component_id
                 ) VALUES
                     ('{imported}', 'zigbee', '{external_id}', '{{}}', 'importedEnergy', 'device', ''),
                     ('{exported}', 'zigbee', '{external_id}', '{{}}', 'exportedEnergy', 'device', ''),
                     ('{power}', 'zigbee', '{external_id}', '{{}}', 'power', 'device', ''),
                     ('{voltage}', 'zigbee', '{external_id}', '{{}}', 'voltage', 'device', ''),
                     ('{outlet_power}', 'zigbee', '{external_id}', '{{l1}}', 'power', 'component', 'l1'),
                     ('{outlet_imported}', 'zigbee', '{external_id}', '{{l1}}', 'importedEnergy', 'component', 'l1');

                 INSERT INTO capability_recording_bounds (capability_id, recording_since) VALUES
                     ('{imported}', '2026-02-20T00:00:00Z'),
                     ('{power}', '2026-02-21T00:00:00Z'),
                     ('{voltage}', '2026-02-22T00:00:00Z'),
                     ('{outlet_power}', '2026-02-23T00:00:00Z'),
                     ('{outlet_imported}', '2026-02-24T00:00:00Z');

                 INSERT INTO energy_counter_rollups (
                     capability_id, bucket_start, bucket_end, first_observed_at, first_value,
                     last_observed_at, last_value, measured_energy, coverage_numerator,
                     coverage_denominator, allocation, provenance
                 ) VALUES
                     ('{imported}', '2026-02-25T00:00:00Z', '2026-02-25T01:00:00Z',
                      '2026-02-25T00:00:00Z', 0, '2026-02-25T01:00:00Z', 10, 10,
                      3600000000000, 3600000000000, 'exact', 'measured_from_counter'),
                     ('{imported}', '2026-03-01T00:00:00Z', '2026-03-01T01:00:00Z',
                      '2026-03-01T00:00:00Z', 100, '2026-03-01T01:00:00Z', 200, 100,
                      3600000000000, 3600000000000, 'exact', 'measured_from_counter'),
                     ('{imported}', '2026-03-01T01:00:00Z', '2026-03-01T02:00:00Z',
                      '2026-03-01T01:00:00Z', 200, '2026-03-01T01:30:00Z', 250, 50,
                      1800000000000, 3600000000000, 'exact', 'measured_from_counter'),
                     ('{outlet_imported}', '2026-03-01T00:00:00Z', '2026-03-01T01:00:00Z',
                      '2026-03-01T00:00:00Z', 0, '2026-03-01T01:00:00Z', 7, 7,
                      3600000000000, 3600000000000, 'exact', 'measured_from_counter');

                 INSERT INTO meter_epochs (capability_id, started_at, ended_at, reason) VALUES
                     ('{imported}', '2026-02-20T00:00:00Z', '2026-03-01T01:00:00Z', 'initial'),
                     ('{imported}', '2026-03-01T01:00:00Z', NULL, 'counter_decrease');

                 INSERT INTO history_missing_intervals (capability_id, started_at, ended_at) VALUES
                     ('{imported}', '2026-03-01T03:00:00Z', '2026-03-01T04:00:00Z'),
                     ('{voltage}', '2026-03-01T02:00:00Z', '2026-03-01T03:00:00Z');

                 INSERT INTO power_rollups (
                     capability_id, bucket_start, bucket_end, scale, mean_value, observed_min,
                     observed_max, estimated_import, estimated_export, coverage_ns, gap_ns
                 ) VALUES
                     ('{power}', '2026-03-01T00:00:00Z', '2026-03-01T01:00:00Z', 0, 1000, 900,
                      1100, 1000, 0, 3600000000000, 0),
                     ('{power}', '2026-03-01T01:00:00Z', '2026-03-01T02:00:00Z', 0, NULL, NULL,
                      NULL, 0, 0, 0, 0),
                     ('{outlet_power}', '2026-03-01T00:00:00Z', '2026-03-01T01:00:00Z', 0, 40,
                      40, 40, 40, 0, 3600000000000, 0);

                 INSERT INTO gauge_rollups (
                     capability_id, gauge_kind, bucket_start, bucket_end, scale, mean_value,
                     observed_min, observed_max, coverage_ns
                 ) VALUES
                     ('{voltage}', 'voltage', '2026-03-01T00:00:00Z', '2026-03-01T01:00:00Z', 1,
                      2301, 2290, 2310, 3600000000000);

                 INSERT INTO capability_observations (
                     observation_id, capability_id, kind, unit, value, scale,
                     constraint_revision_id, schema_version, time_trust, observed_at, received_at
                 ) VALUES
                     ('{power}-early', '{power}', 'power', 'W', 5, 0, 'r1', 1, 'trustworthy',
                      '2026-02-22T12:00:00Z', '2026-02-22T12:00:00Z'),
                     ('{power}-a', '{power}', 'power', 'W', 10, 0, 'r1', 1, 'trustworthy',
                      '2026-03-01T00:10:00Z', '2026-03-01T00:10:00Z'),
                     ('{power}-b', '{power}', 'power', 'W', 20, 0, 'r1', 1, 'trustworthy',
                      '2026-03-01T00:20:00Z', '2026-03-01T00:20:00Z'),
                     ('{power}-c', '{power}', 'power', 'W', 30, 0, 'r1', 1, 'trustworthy',
                      '2026-03-01T00:30:00Z', '2026-03-01T00:30:00Z');

                 INSERT INTO history_gaps (capability_id, reason, onset, until) VALUES
                     ('{power}', 'storage_failure', '2026-03-01T04:00:00Z', '2026-03-01T05:00:00Z');
                 INSERT INTO history_gaps (capability_id, reason, onset, until)
                 VALUES (NULL, 'queue_loss', '2026-03-01T05:00:00Z', '2026-03-01T05:30:00Z')
                 ON CONFLICT (reason, onset) WHERE capability_id IS NULL DO NOTHING;"
            ),
        )
        .await;
        device
    }
}

async fn history(home: &Home, client: &mut Client, query: Value) -> Value {
    let mut action = query;
    action["type"] = json!("historyQuery");
    action["start"] = json!("2026-03-01T00:00:00Z");
    action["end"] = json!("2026-03-01T06:00:00Z");
    action["freshnessLimitMs"] = json!(60_000);
    action["maxPoints"] = json!(1000);
    let sent = client.seal("history", action);
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["type"], "historyQueryResult", "{reply}");
    let mut series = reply["series"].as_array().cloned().unwrap_or_default();
    series.sort_by(|left, right| left["label"].as_str().cmp(&right["label"].as_str()));
    Value::Array(series)
}

fn hour(hour: u32) -> String {
    format!("2026-03-01T{hour:02}:00:00Z")
}

fn interval(kind: &str, start: u32, end: u32) -> Value {
    json!({ "kind": kind, "start": hour(start), "end": hour(end) })
}

fn gap(reason: &str, start: &str, end: &str) -> Value {
    json!({ "kind": "history", "start": start, "end": end, "reason": reason })
}

fn queue_loss() -> Value {
    gap("queue_loss", "2026-03-01T05:00:00Z", "2026-03-01T05:30:00Z")
}

fn storage_failure() -> Value {
    gap("storage_failure", &hour(4), &hour(5))
}

fn coverage(covered_minutes: i64, elapsed_minutes: i64) -> Value {
    const MINUTE_NS: i64 = 60_000_000_000;
    json!({ "coveredNs": covered_minutes * MINUTE_NS, "elapsedNs": elapsed_minutes * MINUTE_NS })
}

fn bucket(start: u32, value: i64, scale: u8, provenance: &str, covered_minutes: i64) -> Value {
    json!({
        "start": hour(start),
        "end": hour(start + 1),
        "value": value,
        "scale": scale,
        "provenance": provenance,
        "coverage": coverage(covered_minutes, 60),
    })
}

fn reading(at: &str, value: i64) -> Value {
    json!({
        "start": at,
        "end": at,
        "value": value,
        "scale": 0,
        "provenance": "measured",
        "coverage": coverage(0, 0),
    })
}

struct Expected {
    capability_id: Uuid,
    label: String,
    resolution: &'static str,
    provenance: &'static str,
    covered_minutes: i64,
    recording_since: &'static str,
    available_since: &'static str,
    meter_epoch_boundaries: Vec<String>,
    gaps: Vec<Value>,
    missing: Vec<Value>,
    points: Vec<Value>,
}

impl Expected {
    fn json(self) -> Value {
        json!({
            "capabilityId": self.capability_id,
            "label": self.label,
            "resolution": self.resolution,
            "sourceResolution": self.resolution,
            "provenance": self.provenance,
            "coverage": coverage(self.covered_minutes, 360),
            "recordingSince": self.recording_since,
            "availableSince": self.available_since,
            "meterEpochBoundaries": self.meter_epoch_boundaries,
            "gaps": self.gaps,
            "missing": self.missing,
            "points": self.points,
        })
    }
}

fn sorted(series: Vec<Expected>) -> Value {
    let mut series: Vec<Value> = series.into_iter().map(Expected::json).collect();
    series.sort_by(|left, right| left["label"].as_str().cmp(&right["label"].as_str()));
    Value::Array(series)
}

fn estimated_from_power(device: &MeteredDevice, metric: &str, value: i64) -> Expected {
    Expected {
        capability_id: device.power,
        label: format!("{metric} {}", device.power),
        resolution: "hourly",
        provenance: "estimated",
        covered_minutes: 60,
        recording_since: "2026-02-21T00:00:00Z",
        available_since: "2026-02-22T12:00:00Z",
        meter_epoch_boundaries: Vec::new(),
        gaps: vec![storage_failure(), queue_loss()],
        missing: vec![
            interval("unavailable", 1, 2),
            interval("missing", 2, 3),
            interval("missing", 3, 4),
            interval("missing", 5, 6),
        ],
        points: vec![bucket(0, value, 0, "estimated", 60)],
    }
}

fn device_scope(device: &MeteredDevice, metric: &str, resolution: &str) -> Value {
    json!({
        "scope": { "type": "device", "deviceId": device.device_id },
        "metric": metric,
        "resolution": resolution,
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn device_energy_history_reads_every_series_of_the_device() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let device = MeteredDevice::seed(&home).await;

    let series = history(
        &home,
        &mut owner,
        device_scope(&device, "importedEnergy", "hourly"),
    )
    .await;

    assert_eq!(
        series,
        sorted(vec![
            Expected {
                capability_id: device.imported,
                label: format!("importedEnergy {}", device.imported),
                resolution: "hourly",
                provenance: "measured",
                covered_minutes: 90,
                recording_since: "2026-02-20T00:00:00Z",
                available_since: "2026-02-25T00:00:00Z",
                meter_epoch_boundaries: vec![hour(1)],
                gaps: vec![queue_loss()],
                missing: vec![
                    interval("rejected", 3, 4),
                    interval("missing", 2, 3),
                    interval("missing", 4, 5),
                    interval("missing", 5, 6),
                ],
                points: vec![
                    bucket(0, 100, 0, "measured", 60),
                    bucket(1, 50, 0, "measured", 30),
                ],
            },
            estimated_from_power(&device, "importedEnergy", 1000),
        ])
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn device_history_reads_raw_gauge_and_estimated_series() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let device = MeteredDevice::seed(&home).await;

    let raw = history(&home, &mut owner, device_scope(&device, "power", "raw")).await;
    let voltage = history(
        &home,
        &mut owner,
        device_scope(&device, "voltage", "hourly"),
    )
    .await;
    let exported = history(
        &home,
        &mut owner,
        device_scope(&device, "exportedEnergy", "hourly"),
    )
    .await;

    assert_eq!(
        raw,
        sorted(vec![Expected {
            capability_id: device.power,
            label: format!("power {}", device.power),
            resolution: "raw",
            provenance: "measured",
            covered_minutes: 0,
            recording_since: "2026-02-21T00:00:00Z",
            available_since: "2026-02-22T12:00:00Z",
            meter_epoch_boundaries: Vec::new(),
            gaps: vec![storage_failure(), queue_loss()],
            missing: vec![
                json!({ "kind": "stale", "start": "2026-03-01T00:10:00.000000001Z", "end": "2026-03-01T00:19:59.999999999Z" }),
                json!({ "kind": "stale", "start": "2026-03-01T00:20:00.000000001Z", "end": "2026-03-01T00:29:59.999999999Z" }),
            ],
            points: vec![
                reading("2026-03-01T00:10:00Z", 10),
                reading("2026-03-01T00:20:00Z", 20),
                reading("2026-03-01T00:30:00Z", 30),
            ],
        }])
    );
    assert_eq!(
        voltage,
        sorted(vec![Expected {
            capability_id: device.voltage,
            label: format!("voltage {}", device.voltage),
            resolution: "hourly",
            provenance: "measured",
            covered_minutes: 60,
            recording_since: "2026-02-22T00:00:00Z",
            available_since: "2026-03-01T00:00:00Z",
            meter_epoch_boundaries: Vec::new(),
            gaps: vec![queue_loss()],
            missing: vec![
                interval("rejected", 2, 3),
                interval("missing", 1, 2),
                interval("missing", 3, 4),
                interval("missing", 4, 5),
                interval("missing", 5, 6),
            ],
            points: vec![bucket(0, 2301, 1, "measured", 60)],
        }])
    );
    assert_eq!(
        exported,
        sorted(vec![estimated_from_power(&device, "exportedEnergy", 0)])
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn component_history_reads_only_that_component() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let device = MeteredDevice::seed(&home).await;

    let series = history(
        &home,
        &mut owner,
        json!({
            "scope": { "type": "component", "deviceId": device.device_id, "componentPath": ["l1"] },
            "metric": "importedEnergy",
            "resolution": "hourly",
        }),
    )
    .await;

    let component = |capability_id: Uuid, provenance, recording_since, value| Expected {
        capability_id,
        label: format!("importedEnergy l1 {capability_id}"),
        resolution: "hourly",
        provenance,
        covered_minutes: 60,
        recording_since,
        available_since: "2026-03-01T00:00:00Z",
        meter_epoch_boundaries: Vec::new(),
        gaps: vec![queue_loss()],
        missing: (1..6)
            .map(|start| interval("missing", start, start + 1))
            .collect(),
        points: vec![bucket(0, value, 0, provenance, 60)],
    };
    assert_eq!(
        series,
        sorted(vec![
            component(device.outlet_power, "estimated", "2026-02-23T00:00:00Z", 40),
            component(
                device.outlet_imported,
                "measured",
                "2026-02-24T00:00:00Z",
                7
            ),
        ])
    );
}

struct MeteredHome {
    grid_power: Uuid,
    grid_imported: Uuid,
    heater_imported: Uuid,
    heater_power: Uuid,
    fridge_power: Uuid,
    strip_l1: Uuid,
    strip_l2: Uuid,
    idle_imported: Uuid,
}

impl MeteredHome {
    /// A Home meter on the grid device and several contributors: a Device with
    /// a measured counter and power, a Device with power only, a power strip
    /// with two outlets, an idle counter, and series the breakdown ignores.
    async fn seed(home: &Home) -> Self {
        let seeded = Self {
            grid_power: Uuid::new_v4(),
            grid_imported: Uuid::new_v4(),
            heater_imported: Uuid::new_v4(),
            heater_power: Uuid::new_v4(),
            fridge_power: Uuid::new_v4(),
            strip_l1: Uuid::new_v4(),
            strip_l2: Uuid::new_v4(),
            idle_imported: Uuid::new_v4(),
        };
        let MeteredHome {
            grid_power,
            grid_imported,
            heater_imported,
            heater_power,
            fridge_power,
            strip_l1,
            strip_l2,
            idle_imported,
        } = seeded;
        let heater_voltage = Uuid::new_v4();
        let retired = Uuid::new_v4();
        let tag = Uuid::new_v4().simple();
        let energy = |capability: Uuid, hour: u32, value: i64| {
            format!(
                "('{capability}', '{start}', '{end}', '{start}', 0, '{end}', {value}, {value},
                  3600000000000, 3600000000000, 'exact', 'measured_from_counter')",
                start = self::hour(hour),
                end = self::hour(hour + 1),
            )
        };
        let power = |capability: Uuid, hour: u32, mean: i64, import: i64| {
            format!(
                "('{capability}', '{start}', '{end}', 0, {mean}, {mean}, {mean}, {import}, 0,
                  3600000000000, 0)",
                start = self::hour(hour),
                end = self::hour(hour + 1),
            )
        };
        let observation = |capability: Uuid, minute: u32, value: i64| {
            format!(
                "('{capability}-{minute}', '{capability}', 'power', 'W', {value}, 0, 'r1', 1,
                  'trustworthy', '2026-03-01T00:{minute:02}:00Z', '2026-03-01T00:{minute:02}:00Z')"
            )
        };
        let pool = &home.state().home.db;
        test_support::clear_home_timezone_and_location(pool).await;
        test_support::execute_sql(
            pool,
            format!(
                "DELETE FROM home_meter_designation_periods;
                 UPDATE capability_identities SET tombstoned_at = now() WHERE tombstoned_at IS NULL;

                 INSERT INTO capability_identities (
                     id, protocol, device_external_id, component_path, kind,
                     physical_scope_kind, physical_scope_component_id
                 ) VALUES
                     ('{grid_power}', 'zigbee', 'grid-{tag}', '{{}}', 'power', 'device', ''),
                     ('{grid_imported}', 'zigbee', 'grid-{tag}', '{{}}', 'importedEnergy', 'device', ''),
                     ('{heater_imported}', 'zigbee', 'heater-{tag}', '{{}}', 'importedEnergy', 'device', ''),
                     ('{heater_power}', 'zigbee', 'heater-{tag}', '{{}}', 'power', 'device', ''),
                     ('{heater_voltage}', 'zigbee', 'heater-{tag}', '{{}}', 'voltage', 'device', ''),
                     ('{fridge_power}', 'matter', 'fridge-{tag}', '{{}}', 'power', 'device', ''),
                     ('{strip_l1}', 'zigbee', 'strip-{tag}', '{{l1}}', 'importedEnergy', 'component', 'l1'),
                     ('{strip_l2}', 'zigbee', 'strip-{tag}', '{{l2}}', 'importedEnergy', 'component', 'l2'),
                     ('{idle_imported}', 'zigbee', 'idle-{tag}', '{{}}', 'importedEnergy', 'device', ''),
                     ('{retired}', 'zigbee', 'retired-{tag}', '{{}}', 'importedEnergy', 'device', '');
                 UPDATE capability_identities SET tombstoned_at = now() WHERE id = '{retired}';

                 INSERT INTO home_meter_designation_periods (
                     id, effective_from, effective_until, power_capability_id,
                     imported_energy_capability_id, exported_energy_capability_id,
                     protocol, device_external_id, component_path,
                     physical_scope_kind, physical_scope_component_id
                 ) VALUES (
                     '{designation}', '2026-02-01T00:00:00Z', NULL, '{grid_power}',
                     '{grid_imported}', NULL, 'zigbee', 'grid-{tag}', '{{}}', 'home', ''
                 );

                 INSERT INTO capability_recording_bounds (capability_id, recording_since)
                 SELECT id, '2026-02-01T00:00:00Z' FROM capability_identities
                 WHERE device_external_id LIKE '%-{tag}';

                 INSERT INTO energy_counter_rollups (
                     capability_id, bucket_start, bucket_end, first_observed_at, first_value,
                     last_observed_at, last_value, measured_energy, coverage_numerator,
                     coverage_denominator, allocation, provenance
                 ) VALUES {energy};

                 INSERT INTO power_rollups (
                     capability_id, bucket_start, bucket_end, scale, mean_value, observed_min,
                     observed_max, estimated_import, estimated_export, coverage_ns, gap_ns
                 ) VALUES {power};

                 INSERT INTO capability_observations (
                     observation_id, capability_id, kind, unit, value, scale,
                     constraint_revision_id, schema_version, time_trust, observed_at, received_at
                 ) VALUES {observations};

                 INSERT INTO energy_counter_rollups (
                     capability_id, bucket_start, bucket_end, first_observed_at, first_value,
                     last_observed_at, last_value, measured_energy, coverage_numerator,
                     coverage_denominator, allocation, provenance
                 ) VALUES {retired_energy};

                 INSERT INTO history_gaps (capability_id, reason, onset, until) VALUES
                     ('{fridge_power}', 'storage_failure', '{gap_start}', '{gap_end}');",
                designation = Uuid::new_v4(),
                energy = [
                    energy(grid_imported, 0, 100),
                    energy(grid_imported, 1, 80),
                    energy(heater_imported, 0, 40),
                    energy(heater_imported, 1, 30),
                    energy(strip_l1, 0, 12),
                    energy(strip_l1, 1, 8),
                    energy(strip_l2, 0, 5),
                ]
                .join(","),
                power = [
                    power(grid_power, 0, 2000, 100),
                    power(grid_power, 1, 1600, 80),
                    power(heater_power, 0, 900, 45),
                    power(heater_power, 1, 700, 35),
                    power(fridge_power, 0, 300, 15),
                    power(fridge_power, 1, 200, 10),
                ]
                .join(","),
                observations = [
                    observation(grid_power, 10, 2100),
                    observation(grid_power, 40, 1900),
                    observation(heater_power, 15, 950),
                    observation(fridge_power, 20, 310),
                    observation(fridge_power, 50, 290),
                ]
                .join(","),
                retired_energy = energy(retired, 0, 500),
                gap_start = self::hour(1),
                gap_end = self::hour(2),
            ),
        )
        .await;
        seeded
    }
}

async fn home_breakdown(home: &Home, client: &mut Client, metric: &str, resolution: &str) -> Value {
    let sent = client.seal(
        "home-history",
        json!({
            "type": "historyQuery",
            "scope": { "type": "home" },
            "metric": metric,
            "resolution": resolution,
            "breakdown": true,
            "start": hour(0),
            "end": hour(2),
            "freshnessLimitMs": 60_000,
            "maxPoints": 1000,
        }),
    );
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["type"], "historyQueryResult", "{reply}");
    reply["breakdown"].clone()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn home_history_breaks_down_every_contributor() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let metered = MeteredHome::seed(&home).await;

    let imported = home_breakdown(&home, &mut owner, "importedEnergy", "hourly").await;
    let power = home_breakdown(&home, &mut owner, "power", "hourly").await;
    let raw = home_breakdown(&home, &mut owner, "power", "raw").await;

    let ranked =
        |metric: &str, capability_id: Uuid, path: &str, rank: Option<u32>, value: Option<i64>| {
            json!({
                "capabilityId": capability_id,
                "label": format!("{metric} {path}{capability_id}"),
                "rank": rank,
                "value": value,
                "scale": 0,
            })
        };
    let rankings = |consuming: Vec<Value>| json!({ "consuming": consuming, "producing": [], "status": "rankingsOnly" });
    let energy = |capability_id, path, rank, value| {
        ranked("importedEnergy", capability_id, path, rank, value)
    };
    assert_eq!(
        imported,
        rankings(vec![
            energy(metered.grid_power, "", Some(1), Some(180)),
            energy(metered.heater_imported, "", Some(2), Some(70)),
            energy(metered.fridge_power, "", Some(3), Some(25)),
            energy(metered.strip_l1, "l1 ", Some(4), Some(20)),
            energy(metered.idle_imported, "", None, None),
            energy(metered.strip_l2, "l2 ", None, None),
        ])
    );
    assert_eq!(
        power,
        rankings(vec![
            ranked("power", metered.heater_power, "", Some(1), Some(700)),
            ranked("power", metered.fridge_power, "", Some(2), Some(200)),
        ])
    );
    assert_eq!(raw, rankings(Vec::new()));
}
