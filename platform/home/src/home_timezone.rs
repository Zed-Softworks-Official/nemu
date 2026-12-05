//! The Home timezone (NEM-415): which IANA timezone defines the Home's days,
//! kept as prospective periods in `home_timezone_periods`.
//!
//! Owners set it; every Membership reads it. The first timezone applies at
//! once. A later change opens a period at the next midnight in the new
//! timezone, so History days and schedules never change mid-day. Nothing
//! here leaves the Controller except inside the History backup.

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::Serialize;
use serde_json::json;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::capabilities::home_calendar::{self, TimezonePeriod};
use crate::db::schema::home_timezone_periods as periods;
use crate::error::{Error, Result};
use crate::events::DeviceEvent;
use crate::members::require_owner;
use crate::pairing::members::active_membership;
use crate::state::{DbPool, Home};

/// The longest timezone name the store keeps.
const MAX_TIMEZONE_LEN: usize = 64;

/// The timezone that covers now, and a change waiting for its midnight.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HomeTimezone {
    pub timezone: Option<String>,
    pub next: Option<PendingTimezone>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingTimezone {
    pub timezone: String,
    pub effective_from: DateTime<Utc>,
}

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = periods)]
#[diesel(check_for_backend(diesel::pg::Pg))]
struct PeriodRow {
    timezone: String,
    effective_from: DateTime<Utc>,
    effective_until: Option<DateTime<Utc>>,
}

impl From<PeriodRow> for TimezonePeriod {
    fn from(row: PeriodRow) -> Self {
        Self {
            timezone: row.timezone,
            effective_from: row.effective_from,
            effective_until: row.effective_until,
        }
    }
}

/// Any Membership reads the Home timezone.
pub async fn read_for_client(home: &Home, auth: &AuthenticatedClient) -> Result<HomeTimezone> {
    active_membership(&home.db, auth).await?;
    read_at(&home.db, Utc::now()).await
}

/// An Owner sets the Home timezone.
pub async fn set_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    timezone: &str,
) -> Result<HomeTimezone> {
    require_owner(home, auth).await?;
    let (timezone, changed) = apply(&home.db, auth.user_id.clone(), timezone, Utc::now()).await?;
    if changed {
        home.emit(DeviceEvent::HomeTimezoneChanged);
    }
    Ok(timezone)
}

/// The Home timezone as it reads at `now`.
pub async fn read_at(db: &DbPool, now: DateTime<Utc>) -> Result<HomeTimezone> {
    interact(db, move |conn| {
        let periods = load_periods(conn)?;
        Ok(view(&periods, now))
    })
    .await
}

/// Sets the Home timezone at `now`: applies it at once when none was set,
/// replaces a change still waiting for its midnight, and otherwise opens a
/// period at the next midnight in `timezone`. Setting the timezone that
/// covers now cancels a waiting change.
pub async fn set_at(
    db: &DbPool,
    actor: Option<String>,
    timezone: &str,
    now: DateTime<Utc>,
) -> Result<HomeTimezone> {
    Ok(apply(db, actor, timezone, now).await?.0)
}

/// Whether `set_at` takes `timezone`: an IANA name this Controller's tz
/// database knows, short enough to store. The clients' timezone list is
/// checked against it (NEM-439).
pub fn accepts(timezone: &str) -> bool {
    !timezone.is_empty()
        && timezone.len() <= MAX_TIMEZONE_LEN
        && home_calendar::parse_timezone(timezone).is_ok()
}

/// [`set_at`], and whether it changed what the Home timezone reads.
async fn apply(
    db: &DbPool,
    actor: Option<String>,
    timezone: &str,
    now: DateTime<Utc>,
) -> Result<(HomeTimezone, bool)> {
    if !accepts(timezone) {
        return Err(Error::bad_request(
            "invalid_timezone",
            "That is not a timezone this Controller knows",
        ));
    }
    let timezone = timezone.to_owned();
    interact(db, move |conn| {
        conn.transaction(|conn| {
            let before = load_periods(conn)?;
            let previous = view(&before, now);
            change(conn, &before, &timezone, now)?;
            let after = view(&load_periods(conn)?, now);
            let changed = after != previous;
            if changed {
                audit::insert_on(conn, &audit_record(actor, &after))?;
            }
            Ok((after, changed))
        })
    })
    .await
}

fn change(
    conn: &mut PgConnection,
    before: &[TimezonePeriod],
    timezone: &str,
    now: DateTime<Utc>,
) -> QueryResult<()> {
    // A change still waiting for its midnight is replaced, never stacked.
    for pending in before.iter().filter(|period| period.effective_from > now) {
        diesel::delete(periods::table.find(pending.effective_from)).execute(conn)?;
    }
    let Some(current) = covering(before, now) else {
        return diesel::insert_into(periods::table)
            .values((
                periods::timezone.eq(timezone),
                periods::effective_from.eq(now),
            ))
            .execute(conn)
            .map(drop);
    };
    let reopened = TimezonePeriod {
        effective_until: None,
        ..current.clone()
    };
    if current.effective_until.is_some() {
        diesel::update(periods::table.find(current.effective_from))
            .set(periods::effective_until.eq(None::<DateTime<Utc>>))
            .execute(conn)?;
    }
    if reopened.timezone == timezone {
        return Ok(());
    }
    let scheduled = home_calendar::schedule_timezone_change(&reopened, timezone, now)
        .map_err(|error| calendar_failure(&error))?;
    diesel::update(periods::table.find(scheduled.closed.effective_from))
        .set(periods::effective_until.eq(scheduled.closed.effective_until))
        .execute(conn)?;
    diesel::insert_into(periods::table)
        .values((
            periods::timezone.eq(&scheduled.opened.timezone),
            periods::effective_from.eq(scheduled.opened.effective_from),
        ))
        .execute(conn)
        .map(drop)
}

pub(crate) fn load_periods(conn: &mut PgConnection) -> QueryResult<Vec<TimezonePeriod>> {
    Ok(periods::table
        .select(PeriodRow::as_select())
        .order(periods::effective_from)
        .load(conn)?
        .into_iter()
        .map(TimezonePeriod::from)
        .collect())
}

/// The period that holds at `now`.
fn covering(periods: &[TimezonePeriod], now: DateTime<Utc>) -> Option<&TimezonePeriod> {
    periods.iter().rev().find(|period| {
        period.effective_from <= now && period.effective_until.is_none_or(|until| now < until)
    })
}

fn view(periods: &[TimezonePeriod], now: DateTime<Utc>) -> HomeTimezone {
    HomeTimezone {
        timezone: covering(periods, now).map(|period| period.timezone.clone()),
        next: periods
            .iter()
            .find(|period| period.effective_from > now)
            .map(|period| PendingTimezone {
                timezone: period.timezone.clone(),
                effective_from: period.effective_from,
            }),
    }
}

fn audit_record(actor: Option<String>, timezone: &HomeTimezone) -> AuditWrite {
    let summary = match (&timezone.timezone, &timezone.next) {
        (_, Some(next)) => format!(
            "Home timezone changes to {} at {}",
            next.timezone,
            next.effective_from.to_rfc3339()
        ),
        (Some(current), None) => format!("Home timezone set to {current}"),
        (None, None) => "Home timezone cleared".to_owned(),
    };
    AuditWrite {
        kind: AuditKind::HomeTimezoneChange,
        actor_user_id: actor,
        summary,
        detail: json!({
            "timezone": timezone.timezone,
            "next": timezone.next,
        }),
    }
}

fn calendar_failure(error: &home_calendar::CalendarError) -> diesel::result::Error {
    diesel::result::Error::QueryBuilderError(error.to_string().into())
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
        .map_err(|error| Error::internal(format!("Home timezone query failed: {error}")))
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn utc(year: i32, month: u32, day: u32, hour: u32, min: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, hour, min, 0)
            .unwrap()
    }

    async fn empty() -> DbPool {
        let pool = crate::db::test_pool();
        crate::test_support::clear_home_timezone_and_location(&pool).await;
        pool
    }

    fn reads(timezone: Option<&str>, next: Option<(&str, DateTime<Utc>)>) -> HomeTimezone {
        HomeTimezone {
            timezone: timezone.map(str::to_owned),
            next: next.map(|(timezone, effective_from)| PendingTimezone {
                timezone: timezone.to_owned(),
                effective_from,
            }),
        }
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_change_reads_back_from_the_first_instant_after_a_skipped_midnight() {
        let _home = crate::db::HOME_TABLES.lock().await;
        let db = empty().await;
        set_at(&db, None, "America/New_York", utc(2026, 1, 1, 12, 0))
            .await
            .unwrap();

        // Havana's 2026-03-08 00:00 never happens: clocks jump to 01:00,
        // which is 05:00 UTC.
        let requested = utc(2026, 3, 7, 17, 0);
        let changed = set_at(&db, None, "America/Havana", requested)
            .await
            .unwrap();
        let skipped_midnight = utc(2026, 3, 8, 5, 0);
        let expected = reads(
            Some("America/New_York"),
            Some(("America/Havana", skipped_midnight)),
        );
        assert_eq!(changed, expected);
        assert_eq!(read_at(&db, requested).await.unwrap(), expected);

        let just_before = skipped_midnight - chrono::Duration::seconds(1);
        assert_eq!(read_at(&db, just_before).await.unwrap(), expected);
        assert_eq!(
            read_at(&db, skipped_midnight).await.unwrap(),
            reads(Some("America/Havana"), None)
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_waiting_change_is_replaced_and_setting_the_current_timezone_cancels_it() {
        let _home = crate::db::HOME_TABLES.lock().await;
        let db = empty().await;
        let first = utc(2026, 6, 1, 12, 0);
        set_at(&db, None, "Europe/London", first).await.unwrap();
        assert_eq!(
            read_at(&db, first).await.unwrap(),
            reads(Some("Europe/London"), None)
        );

        let now = utc(2026, 6, 15, 12, 0);
        set_at(&db, None, "Asia/Tokyo", now).await.unwrap();
        // Tokyo midnight on the 16th is 15:00 UTC on the 15th; Los Angeles
        // midnight on the 16th is 07:00 UTC.
        let replaced = set_at(&db, None, "America/Los_Angeles", now).await.unwrap();
        assert_eq!(
            replaced,
            reads(
                Some("Europe/London"),
                Some(("America/Los_Angeles", utc(2026, 6, 16, 7, 0)))
            )
        );

        let cancelled = set_at(&db, None, "Europe/London", now).await.unwrap();
        assert_eq!(cancelled, reads(Some("Europe/London"), None));
        assert_eq!(
            read_at(&db, utc(2026, 7, 1, 0, 0)).await.unwrap(),
            reads(Some("Europe/London"), None)
        );
    }
}
