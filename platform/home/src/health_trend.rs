//! The Health trend: 24 hours of the Controller's own health, kept in
//! PostgreSQL so it survives a restart. Core samples the host once a minute
//! and records an event each time a service's status changes.
//!
//! It is not History. Its tables are outside the History budget, the Home
//! backup carries none of it, and a restore starts with an empty series.

use std::collections::HashMap;

use chrono::{DateTime, Duration, DurationRound, Utc};
use diesel::prelude::*;
use serde::Serialize;

use crate::caller::AuthenticatedClient;
use crate::db::schema::{health_trend_samples as samples, health_trend_service_events as events};
use crate::error::{Error, Result};
use crate::pairing::members::active_membership;
use crate::state::{DbPool, Home};
use crate::system::{Service, ServiceReport, ServiceStatus};

const SAMPLE_INTERVAL: Duration = Duration::minutes(1);
const KEPT_FOR: Duration = Duration::hours(24);

#[derive(Debug, Clone, PartialEq, Serialize, Queryable, Insertable)]
#[diesel(table_name = samples)]
#[serde(rename_all = "camelCase")]
pub struct TrendSample {
    #[serde(rename = "at")]
    pub sampled_at: DateTime<Utc>,
    pub cpu_percent: Option<f64>,
    pub cpu_temperature_celsius: Option<f64>,
    #[serde(serialize_with = "as_unsigned")]
    pub memory_used_bytes: Option<i64>,
    #[serde(serialize_with = "as_unsigned")]
    pub disk_used_bytes: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEvent {
    pub service: Service,
    pub status: ServiceStatus,
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthTrend {
    pub samples: Vec<TrendSample>,
    pub events: Vec<ServiceEvent>,
}

/// One minute's host readings, before they are stored.
#[derive(Debug, Clone, Copy)]
pub(crate) struct HostSample {
    pub(crate) cpu_percent: Option<f64>,
    pub(crate) cpu_temperature_celsius: Option<f64>,
    pub(crate) memory_used_bytes: Option<u64>,
    pub(crate) disk_used_bytes: Option<u64>,
}

/// What this Core has written: when it last sampled, and each service's
/// last recorded status, read from the database on first use.
#[derive(Debug, Default)]
pub(crate) struct TrendRecorder {
    last_sampled: Option<DateTime<Utc>>,
    recorded: Option<HashMap<Service, ServiceStatus>>,
}

impl TrendRecorder {
    /// Stores a sample when a minute has passed since the last one, and an
    /// event for each service whose status differs from the last recorded.
    pub(crate) async fn record(
        &mut self,
        pool: &DbPool,
        now: DateTime<Utc>,
        host: HostSample,
        services: &[ServiceReport],
    ) -> Result<()> {
        let now = to_stored_precision(now);
        let recorded = match self.recorded.take() {
            Some(recorded) => recorded,
            None => interact(pool, latest_statuses).await?,
        };
        let changed: Vec<ServiceEvent> = services
            .iter()
            .filter(|report| recorded.get(&report.service) != Some(&report.status))
            .map(|report| ServiceEvent {
                service: report.service,
                status: report.status,
                at: to_stored_precision(report.since),
            })
            .collect();
        let due = self
            .last_sampled
            .is_none_or(|last| now - last >= SAMPLE_INTERVAL);
        let sample = due.then(|| stored_sample(now, host));
        let mut next = recorded;
        next.extend(changed.iter().map(|event| (event.service, event.status)));
        let written = interact(pool, move |conn| write(conn, now, sample, &changed)).await;
        if written.is_ok() {
            if due {
                self.last_sampled = Some(now);
            }
            self.recorded = Some(next);
        }
        written
    }
}

fn stored_sample(at: DateTime<Utc>, host: HostSample) -> TrendSample {
    let signed = |bytes: Option<u64>| bytes.and_then(|bytes| i64::try_from(bytes).ok());
    TrendSample {
        sampled_at: at,
        cpu_percent: host.cpu_percent,
        cpu_temperature_celsius: host.cpu_temperature_celsius,
        memory_used_bytes: signed(host.memory_used_bytes),
        disk_used_bytes: signed(host.disk_used_bytes),
    }
}

/// PostgreSQL keeps microseconds; a `since` a client got back must match.
fn to_stored_precision(at: DateTime<Utc>) -> DateTime<Utc> {
    at.duration_trunc(Duration::microseconds(1)).unwrap_or(at)
}

fn write(
    conn: &mut PgConnection,
    now: DateTime<Utc>,
    sample: Option<TrendSample>,
    changed: &[ServiceEvent],
) -> QueryResult<()> {
    conn.transaction(|conn| {
        if let Some(sample) = sample {
            diesel::insert_into(samples::table)
                .values(&sample)
                .on_conflict_do_nothing()
                .execute(conn)?;
            let oldest = now - KEPT_FOR;
            diesel::delete(samples::table.filter(samples::sampled_at.lt(oldest))).execute(conn)?;
            diesel::delete(events::table.filter(events::changed_at.lt(oldest))).execute(conn)?;
        }
        let rows: Vec<_> = changed
            .iter()
            .map(|event| {
                (
                    events::service.eq(text(&event.service)),
                    events::status.eq(text(&event.status)),
                    events::changed_at.eq(event.at),
                )
            })
            .collect();
        diesel::insert_into(events::table)
            .values(&rows)
            .execute(conn)?;
        Ok(())
    })
}

fn latest_statuses(conn: &mut PgConnection) -> QueryResult<HashMap<Service, ServiceStatus>> {
    let rows: Vec<(String, String)> = events::table
        .select((events::service, events::status))
        .order((
            events::service,
            events::changed_at.desc(),
            events::id.desc(),
        ))
        .distinct_on(events::service)
        .load(conn)?;
    Ok(rows
        .into_iter()
        .filter_map(|(service, status)| Some((parse(&service)?, parse(&status)?)))
        .collect())
}

pub async fn read_health_trend(
    home: &Home,
    auth: &AuthenticatedClient,
    since: Option<DateTime<Utc>>,
) -> Result<HealthTrend> {
    active_membership(&home.db, auth).await?;
    interact(&home.db, move |conn| {
        let mut sample_query = samples::table.order(samples::sampled_at).into_boxed();
        let mut event_query = events::table
            .select((events::service, events::status, events::changed_at))
            .order((events::changed_at, events::id))
            .into_boxed();
        if let Some(since) = since {
            sample_query = sample_query.filter(samples::sampled_at.gt(since));
            event_query = event_query.filter(events::changed_at.gt(since));
        }
        let samples = sample_query.load::<TrendSample>(conn)?;
        let events = event_query
            .load::<(String, String, DateTime<Utc>)>(conn)?
            .into_iter()
            // A service a newer Release recorded, read after a rollback.
            .filter_map(|(service, status, at)| {
                Some(ServiceEvent {
                    service: parse(&service)?,
                    status: parse(&status)?,
                    at,
                })
            })
            .collect();
        Ok(HealthTrend { samples, events })
    })
    .await
}

/// The name a value has on the wire, which is also how it is stored.
fn text<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(name)) => name,
        _ => unreachable!("services and statuses serialize as names"),
    }
}

fn parse<T: serde::de::DeserializeOwned>(name: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(name.to_string())).ok()
}

fn as_unsigned<S: serde::Serializer>(
    bytes: &Option<i64>,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    bytes
        .and_then(|bytes| u64::try_from(bytes).ok())
        .serialize(serializer)
}

async fn interact<T: Send + 'static>(
    pool: &DbPool,
    work: impl FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    let conn = pool
        .get()
        .await
        .map_err(|error| Error::internal(format!("db pool error: {error}")))?;
    conn.interact(work)
        .await
        .map_err(|error| Error::internal(format!("db interact error: {error}")))?
        .map_err(|error| Error::internal(format!("health trend query failed: {error}")))
}
