//! The Health trend: 24 hours of the Controller's own health, kept in
//! PostgreSQL so it survives a restart. Core samples the host once a minute
//! and records an event each time a service's status changes.
//!
//! It is not History. Its tables are outside the History budget, the Home
//! backup carries none of it, and a restore starts with an empty series.
//! Core also keeps it in a [`journal`] that a rollback leaves alone.

mod journal;

use std::collections::HashMap;

use chrono::{DateTime, Duration, DurationRound, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};

use crate::caller::AuthenticatedClient;
use crate::db::schema::{health_trend_samples as samples, health_trend_service_events as events};
use crate::error::{Error, Result};
use crate::pairing::members::active_membership;
use crate::state::{DbPool, Home};
use crate::system::{Service, ServiceReport, ServiceStatus};
use journal::Entry;
pub(crate) use journal::TrendJournal;

const SAMPLE_INTERVAL: Duration = Duration::minutes(1);
/// The sampler's 15 s ticks can land a moment before the minute; such a
/// tick still takes the sample, so samples don't slip to 75 s apart.
const SAMPLE_EARLY_BY: Duration = Duration::seconds(5);
const KEPT_FOR: Duration = Duration::hours(24);
/// About 80 KB of samples, so a reply sealed for the Relay stays well
/// under the size Convex accepts.
const SAMPLES_PER_REPLY: usize = 500;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Queryable, Insertable)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    /// More is newer than the last sample: read again with it as `since`.
    pub more: bool,
}

/// Each service's last recorded status and when it changed.
pub(crate) type LastChanges = HashMap<Service, (ServiceStatus, DateTime<Utc>)>;

/// One minute's host readings, before they are stored.
#[derive(Debug, Clone, Copy)]
pub(crate) struct HostSample {
    pub(crate) cpu_percent: Option<f64>,
    pub(crate) cpu_temperature_celsius: Option<f64>,
    pub(crate) memory_used_bytes: Option<u64>,
    pub(crate) disk_used_bytes: Option<u64>,
}

/// What this Core has written: when it last sampled, each service's last
/// recorded status, and the newest time stored, read from the database on
/// first use.
#[derive(Debug)]
pub(crate) struct TrendRecorder {
    journal: TrendJournal,
    last_sampled: Option<DateTime<Utc>>,
    recorded: Option<HashMap<Service, ServiceStatus>>,
    /// A client may have read up to here with `since`, so a change stored
    /// later goes after it.
    newest: Option<DateTime<Utc>>,
}

impl TrendRecorder {
    pub(crate) fn new(journal: TrendJournal) -> Self {
        Self {
            journal,
            last_sampled: None,
            recorded: None,
            newest: None,
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn journal_path(&self) -> &std::path::Path {
        &self.journal.path
    }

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
        self.start(pool).await?;
        let recorded = self.recorded.take().unwrap_or_default();
        let after_newest = |at: DateTime<Utc>| match self.newest {
            Some(newest) if at <= newest => newest + Duration::microseconds(1),
            _ => at,
        };
        let changed: Vec<ServiceEvent> = services
            .iter()
            .filter(|report| recorded.get(&report.service) != Some(&report.status))
            .map(|report| ServiceEvent {
                service: report.service,
                status: report.status,
                at: after_newest(to_stored_precision(report.since)),
            })
            .collect();
        let due = self
            .last_sampled
            .is_none_or(|last| now - last >= SAMPLE_INTERVAL - SAMPLE_EARLY_BY);
        let sample = due.then(|| stored_sample(now, host));
        let mut next = recorded.clone();
        next.extend(changed.iter().map(|event| (event.service, event.status)));
        let written = interact(pool, move |conn| {
            write(conn, now, sample.as_ref(), &changed).map(|()| (sample, changed))
        })
        .await;
        let (sample, changed) = match written {
            Ok(written) => written,
            Err(error) => {
                self.recorded = Some(recorded);
                return Err(error);
            }
        };
        if due {
            self.last_sampled = Some(now);
        }
        self.newest = sample
            .iter()
            .map(|sample| sample.sampled_at)
            .chain(changed.iter().map(|event| event.at))
            .chain(self.newest)
            .max();
        self.recorded = Some(next);
        let entries = sample
            .into_iter()
            .map(Entry::Sample)
            .chain(changed.into_iter().map(Entry::Event))
            .collect();
        if let Err(error) = self.journal.append(now, entries) {
            tracing::warn!(%error, "could not keep the Health trend journal");
        }
        Ok(())
    }

    /// On first use, restores what a rollback took from the trend and
    /// returns each service's last recorded status and when it changed.
    /// Core is left out so that this start shows on the timeline.
    pub(crate) async fn start(&mut self, pool: &DbPool) -> Result<Option<LastChanges>> {
        if self.recorded.is_some() {
            return Ok(None);
        }
        let journaled = self.journal.read().unwrap_or_else(|error| {
            tracing::warn!(%error, "could not read the Health trend journal");
            Vec::new()
        });
        let (mut latest, newest_sample) = interact(pool, move |conn| {
            restore(conn, journaled)?;
            let newest_sample = samples::table
                .select(diesel::dsl::max(samples::sampled_at))
                .first::<Option<DateTime<Utc>>>(conn)?;
            Ok((latest_changes(conn)?, newest_sample))
        })
        .await?;
        self.newest = latest
            .values()
            .map(|&(_, at)| at)
            .chain(newest_sample)
            .max();
        latest.remove(&Service::Core);
        self.recorded = Some(
            latest
                .iter()
                .map(|(&service, &(status, _))| (service, status))
                .collect(),
        );
        Ok(Some(latest))
    }
}

/// Adds the journaled samples and events PostgreSQL doesn't have.
fn restore(conn: &mut PgConnection, journaled: Vec<Entry>) -> QueryResult<()> {
    conn.transaction(|conn| {
        let mut events = Vec::new();
        for entry in journaled {
            match entry {
                Entry::Sample(sample) => {
                    diesel::insert_into(samples::table)
                        .values(&sample)
                        .on_conflict_do_nothing()
                        .execute(conn)?;
                }
                Entry::Event(event) => events.push(event),
            }
        }
        insert_events(conn, &events)
    })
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
    sample: Option<&TrendSample>,
    changed: &[ServiceEvent],
) -> QueryResult<()> {
    conn.transaction(|conn| {
        insert_events(conn, changed)?;
        if let Some(sample) = sample {
            diesel::insert_into(samples::table)
                .values(sample)
                .on_conflict_do_nothing()
                .execute(conn)?;
            let oldest = now - KEPT_FOR;
            diesel::delete(samples::table.filter(samples::sampled_at.lt(oldest))).execute(conn)?;
            let current: Vec<i64> = latest_events().select(events::id).load(conn)?;
            diesel::delete(
                events::table
                    .filter(events::changed_at.lt(oldest))
                    .filter(events::id.ne_all(current)),
            )
            .execute(conn)?;
        }
        Ok(())
    })
}

fn insert_events(conn: &mut PgConnection, changed: &[ServiceEvent]) -> QueryResult<()> {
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
        .on_conflict_do_nothing()
        .execute(conn)?;
    Ok(())
}

/// Each service's newest event, which gives its current status.
fn latest_events() -> events::BoxedQuery<'static, diesel::pg::Pg> {
    events::table
        .order((
            events::service,
            events::changed_at.desc(),
            events::id.desc(),
        ))
        .distinct_on(events::service)
        .into_boxed()
}

fn latest_changes(conn: &mut PgConnection) -> QueryResult<LastChanges> {
    let rows: Vec<(String, String, DateTime<Utc>)> = latest_events()
        .select((events::service, events::status, events::changed_at))
        .load(conn)?;
    Ok(rows
        .into_iter()
        .filter_map(|(service, status, at)| Some((parse(&service)?, (parse(&status)?, at))))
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
        let mut samples = sample_query
            .limit(i64::try_from(SAMPLES_PER_REPLY + 1).unwrap_or(i64::MAX))
            .load::<TrendSample>(conn)?;
        let more = samples.len() > SAMPLES_PER_REPLY;
        if more {
            samples.truncate(SAMPLES_PER_REPLY);
            if let Some(last) = samples.last() {
                event_query = event_query.filter(events::changed_at.le(last.sampled_at));
            }
        }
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
        Ok(HealthTrend {
            samples,
            events,
            more,
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn writing_the_same_service_change_twice_keeps_one_event() {
        let _home = crate::db::HOME_TABLES.lock().await;
        let pool = crate::db::test_pool();
        let at = to_stored_precision(Utc::now());
        let event = ServiceEvent {
            service: Service::Wifi,
            status: ServiceStatus::Degraded,
            at,
        };

        for _ in 0..2 {
            let event = event.clone();
            interact(&pool, move |conn| write(conn, at, None, &[event]))
                .await
                .unwrap();
        }

        let kept: i64 = interact(&pool, move |conn| {
            let mine = events::table
                .filter(events::service.eq("wifi"))
                .filter(events::changed_at.eq(at));
            let kept = mine.count().get_result(conn)?;
            diesel::delete(mine).execute(conn)?;
            Ok(kept)
        })
        .await
        .unwrap();
        assert_eq!(kept, 1);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_change_seen_before_a_stored_sample_is_journaled_after_it() {
        let _home = crate::db::HOME_TABLES.lock().await;
        let pool = crate::db::test_pool();
        let clear = |conn: &mut PgConnection| {
            diesel::delete(events::table).execute(conn)?;
            diesel::delete(samples::table).execute(conn).map(drop)
        };
        interact(&pool, clear).await.unwrap();
        let journal = std::env::temp_dir().join(format!("trend-{}.jsonl", std::process::id()));
        let mut recorder = TrendRecorder::new(TrendJournal::new(journal.clone()));
        let host = HostSample {
            cpu_percent: None,
            cpu_temperature_celsius: None,
            memory_used_bytes: None,
            disk_used_bytes: None,
        };
        let sampled = to_stored_precision(Utc::now());
        recorder.record(&pool, sampled, host, &[]).await.unwrap();

        let report = ServiceReport {
            service: Service::Zigbee,
            status: ServiceStatus::Down,
            level: crate::system::Severity::Critical,
            since: sampled - Duration::seconds(5),
        };
        recorder
            .record(&pool, sampled + Duration::seconds(10), host, &[report])
            .await
            .unwrap();

        let after_sample: i64 = interact(&pool, move |conn| {
            let after = events::table
                .filter(events::changed_at.gt(sampled))
                .count()
                .get_result(conn)?;
            clear(conn)?;
            Ok(after)
        })
        .await
        .unwrap();
        let _ = std::fs::remove_file(journal);
        assert_eq!(after_sample, 1);
    }
}
