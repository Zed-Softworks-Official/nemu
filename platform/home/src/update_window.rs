use std::sync::Arc;

use chrono::{DateTime, NaiveTime, TimeDelta, Utc};
use diesel::prelude::*;
use serde::{Serialize, Serializer};
use serde_json::json;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::db::schema::update_window as window;
use crate::db_conn::query;
use crate::error::{Error, Result};
use crate::members::require_owner;
use crate::pairing::members::active_membership;
use crate::state::Home;

const TIME_FORMAT: &str = "%H:%M";
const SHORTEST: TimeDelta = TimeDelta::hours(1);
const TIMEZONE_OF_A_HOME_WITHOUT_ONE: &str = "UTC";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Queryable)]
pub struct UpdateWindow {
    #[serde(serialize_with = "hours_and_minutes")]
    start: NaiveTime,
    #[serde(serialize_with = "hours_and_minutes")]
    end: NaiveTime,
}

impl Default for UpdateWindow {
    fn default() -> Self {
        Self::parse("03:00", "05:00").expect("the default Update window is valid")
    }
}

impl UpdateWindow {
    fn parse(start: &str, end: &str) -> Result<Self> {
        let time = |text: &str| {
            NaiveTime::parse_from_str(text, TIME_FORMAT)
                .ok()
                .filter(|time| written(*time) == text)
                .ok_or_else(|| {
                    Error::bad_request(
                        "invalid_update_window_time",
                        "The Update window starts and ends at HH:MM, 00:00 to 23:59.",
                    )
                })
        };
        let (start, end) = (time(start)?, time(end)?);
        let length = match end - start {
            length if length < TimeDelta::zero() => length + TimeDelta::days(1),
            length => length,
        };
        if length < SHORTEST {
            return Err(Error::bad_request(
                "update_window_too_short",
                "The Update window must last at least 1 hour.",
            ));
        }
        Ok(Self { start, end })
    }
}

pub async fn read_for_client(home: &Home, auth: &AuthenticatedClient) -> Result<UpdateWindow> {
    active_membership(auth)?;
    query(home, load).await
}

pub async fn set_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    start: &str,
    end: &str,
) -> Result<UpdateWindow> {
    require_owner(auth)?;
    let wanted = UpdateWindow::parse(start, end)?;
    let actor = auth.user_id();
    query(home, move |conn| {
        conn.transaction(|conn| {
            if load(conn)? == wanted {
                return Ok(());
            }
            let times = (
                window::start_time.eq(wanted.start),
                window::end_time.eq(wanted.end),
            );
            diesel::insert_into(window::table)
                .values((window::singleton.eq(true), times))
                .on_conflict(window::singleton)
                .do_update()
                .set(times)
                .execute(conn)?;
            audit::insert_on(conn, &audit_record(actor, wanted)).map(drop)
        })
    })
    .await?;
    tell_updater_now(home).await;
    Ok(wanted)
}

pub(crate) async fn tell_updater_now(home: &Home) {
    if let Err(error) = tell_updater(home, Utc::now()).await {
        tracing::warn!(%error, "the Updater does not have the Update window yet");
    }
}

pub async fn tell_updater(home: &Home, now: DateTime<Utc>) -> std::result::Result<(), String> {
    let UpdateWindow { start, end } = query(home, load).await.map_err(|error| error.message)?;
    let timezone = crate::home_timezone::read_at(&home.db, now)
        .await
        .map_err(|error| error.message)?
        .timezone
        .unwrap_or_else(|| TIMEZONE_OF_A_HOME_WITHOUT_ONE.to_owned());
    let updater = Arc::clone(&home.updater);
    tokio::task::spawn_blocking(move || {
        updater.set_update_window(&written(start), &written(end), &timezone)
    })
    .await
    .map_err(|error| error.to_string())
    .and_then(|told| told)
}

fn load(conn: &mut PgConnection) -> QueryResult<UpdateWindow> {
    window::table
        .select((window::start_time, window::end_time))
        .first(conn)
        .optional()
        .map(Option::unwrap_or_default)
}

fn audit_record(actor: Option<String>, UpdateWindow { start, end }: UpdateWindow) -> AuditWrite {
    let (start, end) = (written(start), written(end));
    AuditWrite {
        kind: AuditKind::UpdateWindowChange,
        actor_user_id: actor,
        summary: format!("Update window set to {start} to {end}"),
        detail: json!({ "start": start, "end": end }),
    }
}

fn written(time: NaiveTime) -> String {
    time.format(TIME_FORMAT).to_string()
}

fn hours_and_minutes<S: Serializer>(
    time: &NaiveTime,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(&written(*time))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_of_an_hour_or_more_is_accepted_across_midnight_too() {
        for (start, end) in [
            ("03:00", "04:00"),
            ("23:30", "00:30"),
            ("03:00", "02:59"),
            ("00:00", "23:59"),
        ] {
            let window = UpdateWindow::parse(start, end).unwrap();
            assert_eq!(json!(window), json!({ "start": start, "end": end }));
        }
    }

    #[test]
    fn a_window_is_refused_with_the_reason() {
        for (start, end, code) in [
            ("3:00", "05:00", "invalid_update_window_time"),
            ("03:00", "24:00", "invalid_update_window_time"),
            ("03:00:00", "05:00", "invalid_update_window_time"),
            ("03:00", "", "invalid_update_window_time"),
            ("03:00", "03:00", "update_window_too_short"),
            ("03:00", "03:59", "update_window_too_short"),
            ("23:30", "00:29", "update_window_too_short"),
        ] {
            let refused = UpdateWindow::parse(start, end).unwrap_err();
            assert_eq!(refused.code, code, "{start} {end}");
        }
    }
}
