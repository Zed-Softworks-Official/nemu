use std::sync::Arc;
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, SubsecRound, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Client, Home};
use nemu_home::test_support;

fn today() -> DateTime<Utc> {
    Utc::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc()
}

struct Meter {
    device_id: Uuid,
    external_id: String,
    capability_id: Uuid,
}

impl Meter {
    async fn install(home: &Home) -> Self {
        let state = &home.state().home;
        test_support::clear_home_timezone_and_location(&state.db).await;
        state
            .capabilities
            .spawn_history_loop(Arc::clone(&state.cache));
        let device_id = Uuid::new_v4();
        let external_id = format!("plug-{}", device_id.simple());
        test_support::execute_sql(
            &state.db,
            format!(
                "INSERT INTO devices (id, external_id, friendly_name, device_type, protocol)
                 VALUES ('{device_id}', '{external_id}', 'Plug', 'plug', 'zigbee')"
            ),
        )
        .await;
        let mut meter = Self {
            device_id,
            external_id,
            capability_id: Uuid::nil(),
        };
        let registered =
            nemu_home::capabilities::register_adapter_manifest(state, meter.manifest(), Utc::now())
                .await
                .unwrap();
        meter.capability_id = registered[0].id.into_uuid();
        meter
    }

    fn identity(&self) -> Value {
        json!({
            "device": { "protocol": "zigbee", "externalId": self.external_id },
            "componentPath": [],
            "kind": "power",
            "physicalScope": { "kind": "device" },
        })
    }

    fn manifest(&self) -> nemu_home::capabilities::AdapterCapabilityManifest {
        serde_json::from_value(json!({
            "schemaVersion": 1,
            "supportedObservationEnvelopeVersions": [1],
            "device": { "protocol": "zigbee", "externalId": self.external_id },
            "capabilities": [{
                "identity": self.identity(),
                "unit": "W",
                "directionality": "bidirectional",
                "constraintRevisions": [{
                    "revisionId": "test-power",
                    "declaredAt": "2026-01-01T00:00:00Z",
                    "effectiveAt": "2026-01-01T00:00:00Z",
                    "scale": 0,
                    "bounds": { "minimum": -100000, "maximum": 100000 },
                    "resolution": 1,
                    "freshnessMs": 600000,
                    "historyAdmission": { "maximumObservations": 60, "intervalMs": 60000 },
                }],
            }],
        }))
        .unwrap()
    }

    async fn observe(&self, home: &Home, at: DateTime<Utc>, watts: i64) {
        let report = serde_json::from_value(json!({
            "schemaVersion": 1,
            "observationId": format!("obs-{}", Uuid::new_v4().simple()),
            "observedAt": at,
            "timeTrust": "trustworthy",
            "observations": [{
                "identity": self.identity(),
                "reading": { "status": "value", "value": { "value": watts, "scale": 0, "constraintRevisionId": "test-power" } },
            }],
        }))
        .unwrap();
        nemu_home::capabilities::admit_adapter(
            &home.state().home,
            self.manifest(),
            report,
            Utc::now(),
        )
        .await
        .unwrap();
    }

    async fn record_quietly(&self, home: &Home, readings: &[(DateTime<Utc>, i64)]) {
        let capability_id = self.capability_id;
        let since = (today() - Duration::days(2)).to_rfc3339();
        test_support::execute_sql(
            &home.state().home.db,
            format!(
                "INSERT INTO capability_recording_bounds (capability_id, recording_since)
                 VALUES ('{capability_id}', '{since}') ON CONFLICT DO NOTHING"
            ),
        )
        .await;
        for (at, watts) in readings {
            self.observe_quietly(home, *at, *watts).await;
        }
    }

    async fn observe_quietly(&self, home: &Home, at: DateTime<Utc>, watts: i64) {
        let capability_id = self.capability_id;
        test_support::execute_sql(
            &home.state().home.db,
            format!(
                "INSERT INTO capability_observations (
                     observation_id, capability_id, kind, unit, value, scale,
                     constraint_revision_id, schema_version, time_trust, observed_at, received_at
                 ) VALUES (
                     'quiet-{id}', '{capability_id}', 'power', 'W', {watts}, 0, 'test-power', 1,
                     'trustworthy', '{at}', '{at}'
                 )",
                id = Uuid::new_v4().simple(),
                at = at.to_rfc3339(),
            ),
        )
        .await;
    }

    fn raw(&self, start: DateTime<Utc>, end: DateTime<Utc>) -> Value {
        json!({
            "type": "historyQuery",
            "scope": { "type": "device", "deviceId": self.device_id },
            "metric": "power",
            "resolution": "raw",
            "start": start,
            "end": end,
            "freshnessLimitMs": 600_000,
            "maxPoints": 1000,
        })
    }
}

async fn query(home: &Home, client: &mut Client, query: &Value) -> Value {
    let sent = client.seal(&format!("history-{}", Uuid::new_v4()), query.clone());
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["type"], "historyQueryResult", "{reply}");
    reply
}

fn readings(reply: &Value) -> Vec<(DateTime<Utc>, i64)> {
    let series = reply["series"].as_array().unwrap();
    assert!(series.len() <= 1, "{reply}");
    series
        .first()
        .map(|series| {
            series["points"]
                .as_array()
                .unwrap()
                .iter()
                .map(|point| {
                    (
                        point["start"].as_str().unwrap().parse().unwrap(),
                        point["value"].as_i64().unwrap(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

async fn eventually(
    home: &Home,
    client: &mut Client,
    request: &Value,
    expected: &[(DateTime<Utc>, i64)],
) {
    let deadline = tokio::time::Instant::now() + StdDuration::from_secs(10);
    loop {
        let read = readings(&query(home, client, request).await);
        if read == expected {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "History kept answering {read:?}, expected {expected:?}"
        );
        tokio::time::sleep(StdDuration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_finished_period_is_served_again_from_the_cache() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let meter = Meter::install(&home).await;
    let yesterday = meter.raw(today() - Duration::days(1), today());
    let morning = today() - Duration::hours(20);
    let evening = today() - Duration::hours(4);
    meter
        .record_quietly(&home, &[(morning, 100), (evening, 300)])
        .await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(morning, 100), (evening, 300)]
    );

    meter
        .observe_quietly(&home, today() - Duration::hours(12), 200)
        .await;

    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(morning, 100), (evening, 300)],
        "a change Core didn't make isn't seen while yesterday is cached"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_late_observation_for_a_finished_period_shows_up_on_the_next_read() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let meter = Meter::install(&home).await;
    let yesterday = meter.raw(today() - Duration::days(1), today());
    let morning = today() - Duration::hours(20);
    let evening = today() - Duration::hours(4);
    meter
        .record_quietly(&home, &[(morning, 100), (evening, 300)])
        .await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(morning, 100), (evening, 300)]
    );

    let noon = today() - Duration::hours(12);
    meter.observe(&home, noon, 200).await;

    eventually(
        &home,
        &mut owner,
        &yesterday,
        &[(morning, 100), (noon, 200), (evening, 300)],
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_new_observation_in_the_current_period_shows_up_right_away() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let meter = Meter::install(&home).await;
    let yesterday_and_today = meter.raw(today() - Duration::days(1), today() + Duration::days(1));
    let evening = today() - Duration::hours(4);
    meter.record_quietly(&home, &[(evening, 300)]).await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday_and_today).await),
        [(evening, 300)]
    );

    let just_now = (Utc::now() - Duration::seconds(1))
        .trunc_subsecs(0)
        .max(today());
    meter.observe_quietly(&home, just_now, 400).await;

    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday_and_today).await),
        [(evening, 300), (just_now, 400)]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_home_timezone_change_recomputes_finished_periods() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let meter = Meter::install(&home).await;
    let yesterday = meter.raw(today() - Duration::days(1), today());
    let evening = today() - Duration::hours(4);
    meter.record_quietly(&home, &[(evening, 300)]).await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(evening, 300)]
    );
    let noon = today() - Duration::hours(12);
    meter.observe_quietly(&home, noon, 200).await;

    let sent = owner.seal(
        "timezone",
        json!({ "type": "setHomeTimezone", "timezone": "Pacific/Kiritimati" }),
    );
    let changed = home.exchange(&owner, &sent).await;
    assert_eq!(changed["type"], "homeTimezone", "{changed}");

    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(noon, 200), (evening, 300)]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn history_works_the_same_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let meter = Meter::install(&home).await;
    let yesterday = meter.raw(today() - Duration::days(1), today());
    let morning = today() - Duration::hours(20);
    let evening = today() - Duration::hours(4);
    meter
        .record_quietly(&home, &[(morning, 100), (evening, 300)])
        .await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(morning, 100), (evening, 300)]
    );

    let noon = today() - Duration::hours(12);
    meter.observe(&home, noon, 200).await;
    eventually(
        &home,
        &mut owner,
        &yesterday,
        &[(morning, 100), (noon, 200), (evening, 300)],
    )
    .await;

    let night = today() - Duration::hours(2);
    meter.observe_quietly(&home, night, 50).await;
    assert_eq!(
        readings(&query(&home, &mut owner, &yesterday).await),
        [(morning, 100), (noon, 200), (evening, 300), (night, 50)]
    );
}

async fn seed_strip(home: &Home, outlets: u32) -> (Uuid, Vec<Uuid>) {
    let pool = &home.state().home.db;
    test_support::clear_home_timezone_and_location(pool).await;
    let device_id = Uuid::new_v4();
    let external_id = format!("strip-{}", device_id.simple());
    let outlet_ids: Vec<Uuid> = (0..outlets).map(|_| Uuid::new_v4()).collect();
    let at = (today() - Duration::hours(6)).to_rfc3339();
    let since = (today() - Duration::days(2)).to_rfc3339();
    let rows = |row: &dyn Fn(usize, &Uuid) -> String| {
        outlet_ids
            .iter()
            .enumerate()
            .map(|(index, id)| row(index, id))
            .collect::<Vec<_>>()
            .join(",")
    };
    test_support::execute_sql(
        pool,
        format!(
            "INSERT INTO devices (id, external_id, friendly_name, device_type, protocol)
             VALUES ('{device_id}', '{external_id}', 'Strip', 'strip', 'zigbee');
             INSERT INTO capability_identities (
                 id, protocol, device_external_id, component_path, kind,
                 physical_scope_kind, physical_scope_component_id
             ) VALUES {identities};
             INSERT INTO capability_recording_bounds (capability_id, recording_since)
             VALUES {bounds};
             INSERT INTO capability_observations (
                 observation_id, capability_id, kind, unit, value, scale,
                 constraint_revision_id, schema_version, time_trust, observed_at, received_at
             ) VALUES {observations};",
            identities = rows(&|index, id| format!(
                "('{id}', 'zigbee', '{external_id}', '{{l1}}', 'power', 'component', 'sensor{index}')"
            )),
            bounds = rows(&|_, id| format!("('{id}', '{since}')")),
            observations = rows(&|index, id| format!(
                "('{id}-a', '{id}', 'power', 'W', {index}, 0, 'r1', 1, 'trustworthy', '{at}', '{at}')"
            )),
        ),
    )
    .await;
    (device_id, outlet_ids)
}

fn capability_ids(reply: &Value) -> Vec<Uuid> {
    reply["series"]
        .as_array()
        .unwrap()
        .iter()
        .map(|series| series["capabilityId"].as_str().unwrap().parse().unwrap())
        .collect()
}

async fn all_pages(home: &Home, client: &mut Client, request: &Value) -> Vec<Vec<Uuid>> {
    let mut reply = query(home, client, request).await;
    let mut pages = vec![capability_ids(&reply)];
    while let Some(cursor) = reply["nextCursor"].as_str().map(str::to_string) {
        assert_eq!(reply["incomplete"], true, "{reply}");
        reply = query(
            home,
            client,
            &json!({ "type": "historyQuery", "cursor": cursor }),
        )
        .await;
        pages.push(capability_ids(&reply));
    }
    pages
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_finished_period_pages_through_its_continuation_cursor() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let (device_id, mut outlets) = seed_strip(&home, 21).await;
    outlets.sort_unstable();
    let yesterday = json!({
        "type": "historyQuery",
        "scope": { "type": "component", "deviceId": device_id, "componentPath": ["l1"] },
        "metric": "power",
        "resolution": "raw",
        "start": today() - Duration::days(1),
        "end": today(),
        "freshnessLimitMs": 600_000,
        "maxPoints": 1000,
    });
    let pages = [outlets[..20].to_vec(), outlets[20..].to_vec()];

    assert_eq!(all_pages(&home, &mut owner, &yesterday).await, pages);
    assert_eq!(all_pages(&home, &mut owner, &yesterday).await, pages);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_never_sees_gap_reasons_an_owner_read_cached() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let meter = Meter::install(&home).await;
    let yesterday = meter.raw(today() - Duration::days(1), today());
    meter
        .record_quietly(&home, &[(today() - Duration::hours(4), 300)])
        .await;
    test_support::execute_sql(
        &home.state().home.db,
        format!(
            "INSERT INTO history_gaps (capability_id, reason, onset, until)
             VALUES ('{}', 'storage_failure', '{}', '{}')",
            meter.capability_id,
            (today() - Duration::hours(10)).to_rfc3339(),
            (today() - Duration::hours(9)).to_rfc3339(),
        ),
    )
    .await;
    let gaps = |reply: &Value| reply["series"][0]["gaps"].clone();

    let read_by_owner = query(&home, &mut owner, &yesterday).await;
    let read_by_member = query(&home, &mut member, &yesterday).await;

    assert_eq!(gaps(&read_by_owner)[0]["reason"], "storage_failure");
    assert_eq!(
        gaps(&read_by_member),
        json!([{
            "kind": "history",
            "start": today() - Duration::hours(10),
            "end": today() - Duration::hours(9),
        }])
    );
}
