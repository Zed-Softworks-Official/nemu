
use chrono::{DateTime, Duration, Utc};
use diesel::prelude::*;
use uuid::Uuid;

use crate::db::schema::{relay_outcomes, relay_replay_windows};
use crate::relay_crypto::replay::ReplayWindow;
use crate::state::DbPool;

pub(crate) fn outcome_retention() -> Duration {
    Duration::hours(24)
}

async fn interact<T: Send + 'static>(
    pool: &DbPool,
    run: impl FnOnce(&mut PgConnection) -> Result<T, diesel::result::Error> + Send + 'static,
) -> Result<T, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(run)
        .await
        .map_err(|e| format!("db interact error: {e}"))?
        .map_err(|e| e.to_string())
}


pub async fn load_window(pool: &DbPool, access_client_id: Uuid) -> Result<ReplayWindow, String> {
    let row = interact(pool, move |conn| {
        relay_replay_windows::table
            .find(access_client_id)
            .select((relay_replay_windows::highest, relay_replay_windows::seen))
            .first::<(i64, i64)>(conn)
            .optional()
    })
    .await?;
    Ok(
        row.map_or_else(ReplayWindow::default, |(highest, seen)| ReplayWindow {
            highest: highest as u64,
            seen: seen as u64,
        }),
    )
}

pub async fn accept_counter(
    pool: &DbPool,
    access_client_id: Uuid,
    counter: u64,
) -> Result<bool, String> {
    interact(pool, move |conn| {
        conn.transaction(|conn| {
            let now = Utc::now();
            diesel::insert_into(relay_replay_windows::table)
                .values((
                    relay_replay_windows::access_client_id.eq(access_client_id),
                    relay_replay_windows::highest.eq(0_i64),
                    relay_replay_windows::seen.eq(0_i64),
                    relay_replay_windows::updated_at.eq(now),
                ))
                .on_conflict_do_nothing()
                .execute(conn)?;
            let (highest, seen) = relay_replay_windows::table
                .find(access_client_id)
                .select((relay_replay_windows::highest, relay_replay_windows::seen))
                .for_update()
                .first::<(i64, i64)>(conn)?;
            let window = ReplayWindow {
                highest: highest as u64,
                seen: seen as u64,
            };
            let Ok(next) = window.accept(counter) else {
                return Ok(false);
            };
            diesel::update(relay_replay_windows::table.find(access_client_id))
                .set((
                    relay_replay_windows::highest.eq(next.highest as i64),
                    relay_replay_windows::seen.eq(next.seen as i64),
                    relay_replay_windows::updated_at.eq(now),
                ))
                .execute(conn)?;
            Ok(true)
        })
    })
    .await
}


#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    New,
    Retry(Option<String>),
    Mismatch,
}

pub async fn claim(
    pool: &DbPool,
    access_client_id: Uuid,
    request_id: &str,
    body_sha256: [u8; 32],
    now: DateTime<Utc>,
) -> Result<Claim, String> {
    let request_id = request_id.to_string();
    interact(pool, move |conn| {
        conn.transaction(|conn| {
            let key = relay_outcomes::table
                .filter(relay_outcomes::access_client_id.eq(access_client_id))
                .filter(relay_outcomes::request_id.eq(&request_id));
            diesel::delete(key.filter(relay_outcomes::retain_until.le(now))).execute(conn)?;
            let inserted = diesel::insert_into(relay_outcomes::table)
                .values((
                    relay_outcomes::access_client_id.eq(access_client_id),
                    relay_outcomes::request_id.eq(&request_id),
                    relay_outcomes::body_sha256.eq(body_sha256.as_slice()),
                    relay_outcomes::created_at.eq(now),
                    relay_outcomes::retain_until.eq(now + outcome_retention()),
                ))
                .on_conflict_do_nothing()
                .execute(conn)?;
            if inserted == 1 {
                return Ok(Claim::New);
            }
            let (stored_hash, response) = key
                .select((relay_outcomes::body_sha256, relay_outcomes::response))
                .first::<(Vec<u8>, Option<String>)>(conn)?;
            if stored_hash != body_sha256 {
                return Ok(Claim::Mismatch);
            }
            Ok(Claim::Retry(response))
        })
    })
    .await
}

pub async fn save_outcome(
    pool: &DbPool,
    access_client_id: Uuid,
    request_id: &str,
    response: String,
) -> Result<(), String> {
    let request_id = request_id.to_string();
    interact(pool, move |conn| {
        diesel::update(
            relay_outcomes::table
                .filter(relay_outcomes::access_client_id.eq(access_client_id))
                .filter(relay_outcomes::request_id.eq(&request_id)),
        )
        .set(relay_outcomes::response.eq(Some(response)))
        .execute(conn)
        .map(|_| ())
    })
    .await
}

pub async fn sweep(pool: &DbPool, now: DateTime<Utc>) -> Result<(), String> {
    interact(pool, move |conn| {
        diesel::delete(relay_outcomes::table.filter(relay_outcomes::retain_until.le(now)))
            .execute(conn)
            .map(|_| ())
    })
    .await
}
