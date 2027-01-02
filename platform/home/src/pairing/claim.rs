use std::fmt;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use diesel::prelude::*;
use nemu_system::BootTime;
use uuid::Uuid;

use crate::account_proof::AccountIdentity;
use crate::audit::{self, AuditKind, AuditWrite};
use crate::db::models::{Member, NewMember};
use crate::db::schema::{claim_window, members};
use crate::host_time::HostTime;
use crate::identity::{self, REGISTERED_CONTROLLER_ID_SETTING, set_string};
use crate::pairing::members::normalize_email;
use crate::state::DbPool;

pub(crate) const CLAIM_WINDOW: Duration = Duration::minutes(30);

pub(crate) const REOPEN_BY_RESTARTING: &str =
    "Unplug the Controller, wait ten seconds, plug it in again, then try again.";

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = claim_window)]
#[diesel(check_for_backend(diesel::pg::Pg))]
struct WindowRow {
    expires_at: DateTime<Utc>,
    claimed_at: Option<DateTime<Utc>>,
    claimed_email: Option<String>,
    boot_id: Option<Uuid>,
    closes_at_uptime_ms: Option<i64>,
}

impl WindowRow {
    fn open_until(&self, now: HostTime) -> Option<DateTime<Utc>> {
        if self.claimed_at.is_some() {
            return None;
        }
        let left = match (now.boot, self.closes_at_uptime_ms) {
            (Some(boot), Some(closes_at)) if self.boot_id == Some(boot.boot_id) => {
                Duration::milliseconds(closes_at - uptime_ms(boot))
            }
            _ => self.expires_at - now.wall,
        };
        (left > Duration::zero()).then(|| now.wall + left)
    }
}

fn uptime_ms(boot: BootTime) -> i64 {
    boot.uptime.as_millis() as i64
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimStatus {
    Claimed { email: Option<String> },
    Open { expires_at: DateTime<Utc> },
    Closed,
}

fn timestamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Secs, true)
}

impl fmt::Display for ClaimStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Claimed { email: Some(email) } => write!(f, "claimed by {email}"),
            Self::Claimed { email: None } => write!(f, "claimed"),
            Self::Open { expires_at } => {
                write!(f, "open until {}", timestamp(*expires_at))
            }
            Self::Closed => write!(
                f,
                "closed: the Claim window has closed. {REOPEN_BY_RESTARTING}"
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenOutcome {
    Opened { expires_at: DateTime<Utc> },
    AlreadyClaimed(ClaimStatus),
    Unregistered,
}

#[derive(Debug)]
pub(crate) enum ClaimOutcome {
    Claimed(Member),
    WindowClosed,
    AlreadyClaimed,
}

type Conn = diesel::PgConnection;

fn window(conn: &mut Conn) -> QueryResult<Option<WindowRow>> {
    claim_window::table
        .select(WindowRow::as_select())
        .first(conn)
        .optional()
}

fn locked_window(conn: &mut Conn) -> QueryResult<Option<WindowRow>> {
    claim_window::table
        .select(WindowRow::as_select())
        .for_update()
        .first(conn)
        .optional()
}

pub(crate) fn member_count(conn: &mut Conn) -> QueryResult<i64> {
    members::table.count().get_result(conn)
}

fn status_on(conn: &mut Conn, now: HostTime) -> QueryResult<ClaimStatus> {
    let row = window(conn)?;
    if member_count(conn)? > 0 {
        let email = match row.and_then(|row| row.claimed_email) {
            Some(email) => Some(email),
            None => members::table
                .filter(members::role.eq("owner"))
                .order(members::created_at.asc())
                .select(members::email)
                .first::<String>(conn)
                .optional()?,
        };
        return Ok(ClaimStatus::Claimed { email });
    }
    Ok(match row.and_then(|row| row.open_until(now)) {
        Some(expires_at) => ClaimStatus::Open { expires_at },
        None => ClaimStatus::Closed,
    })
}

fn open_on(conn: &mut Conn, now: HostTime) -> QueryResult<DateTime<Utc>> {
    let expires_at = now.wall + CLAIM_WINDOW;
    let boot_id = now.boot.map(|boot| boot.boot_id);
    let closes_at_uptime_ms = now
        .boot
        .map(|boot| uptime_ms(boot) + CLAIM_WINDOW.num_milliseconds());
    diesel::insert_into(claim_window::table)
        .values((
            claim_window::id.eq(true),
            claim_window::opened_at.eq(now.wall),
            claim_window::expires_at.eq(expires_at),
            claim_window::boot_id.eq(boot_id),
            claim_window::closes_at_uptime_ms.eq(closes_at_uptime_ms),
        ))
        .on_conflict(claim_window::id)
        .do_update()
        .set((
            claim_window::opened_at.eq(now.wall),
            claim_window::expires_at.eq(expires_at),
            claim_window::claimed_at.eq(None::<DateTime<Utc>>),
            claim_window::claimed_email.eq(None::<String>),
            claim_window::boot_id.eq(boot_id),
            claim_window::closes_at_uptime_ms.eq(closes_at_uptime_ms),
        ))
        .execute(conn)?;
    Ok(expires_at)
}

fn audit_opening_on(
    conn: &mut Conn,
    source: &str,
    summary: &str,
    expires_at: DateTime<Utc>,
) -> Result<(), anyhow::Error> {
    audit::insert_on(
        conn,
        &AuditWrite {
            kind: AuditKind::ClaimWindow,
            actor_user_id: None,
            summary: summary.to_string(),
            detail: serde_json::json!({
                "action": "open_claim_window",
                "source": source,
                "expiresAt": timestamp(expires_at),
            }),
        },
    )?;
    Ok(())
}

async fn interact<T: Send + 'static>(
    pool: &DbPool,
    work: impl FnOnce(&mut Conn) -> Result<T, anyhow::Error> + Send + 'static,
) -> Result<T, String> {
    let conn = pool
        .get()
        .await
        .map_err(|error| format!("db pool error: {error}"))?;
    conn.interact(move |conn| conn.transaction(work))
        .await
        .map_err(|error| format!("db interact error: {error}"))?
        .map_err(|error| error.to_string())
}

pub async fn status(pool: &DbPool, now: HostTime) -> Result<ClaimStatus, String> {
    interact(pool, move |conn| Ok(status_on(conn, now)?)).await
}

pub async fn is_claimable(pool: &DbPool, now: HostTime) -> Result<bool, String> {
    Ok(matches!(status(pool, now).await?, ClaimStatus::Open { .. }))
}

pub async fn may_open_link(
    pool: &DbPool,
    subject: &str,
    email: Option<&str>,
    now: HostTime,
) -> Result<bool, String> {
    let subject = subject.trim().to_string();
    let email = email.and_then(|email| normalize_email(email).ok());
    interact(pool, move |conn| {
        match status_on(conn, now)? {
            ClaimStatus::Open { .. } => return Ok(true),
            ClaimStatus::Closed => return Ok(false),
            ClaimStatus::Claimed { .. } => {}
        }
        if subject.is_empty() {
            return Ok(false);
        }
        let member = diesel::select(diesel::dsl::exists(
            members::table.filter(members::user_id.eq(&subject)),
        ))
        .get_result::<bool>(conn)?;
        let Some(email) = email.filter(|_| !member) else {
            return Ok(member);
        };
        Ok(diesel::select(diesel::dsl::exists(
            members::table
                .filter(members::email.eq(email))
                .filter(members::status.eq("pending"))
                .filter(members::user_id.is_null().or(members::user_id.eq(&subject))),
        ))
        .get_result::<bool>(conn)?)
    })
    .await
}

fn registered_on(conn: &mut Conn, controller_id: &str) -> Result<bool, anyhow::Error> {
    identity::registered_on(conn, controller_id).map_err(anyhow::Error::msg)
}

pub async fn record_registration(
    pool: &DbPool,
    controller_id: &str,
    now: HostTime,
) -> Result<Option<DateTime<Utc>>, String> {
    let controller_id = controller_id.to_string();
    interact(pool, move |conn| {
        locked_window(conn)?;
        if registered_on(conn, &controller_id)? {
            return Ok(None);
        }
        set_string(conn, REGISTERED_CONTROLLER_ID_SETTING, &controller_id)
            .map_err(anyhow::Error::msg)?;
        if member_count(conn)? > 0 {
            return Ok(None);
        }
        Ok(Some(open_on(conn, now)?))
    })
    .await
}

pub async fn open_on_boot(
    pool: &DbPool,
    controller_id: &str,
    now: HostTime,
) -> Result<Option<DateTime<Utc>>, String> {
    let controller_id = controller_id.to_string();
    interact(pool, move |conn| {
        let row = locked_window(conn)?;
        if !registered_on(conn, &controller_id)? || member_count(conn)? > 0 {
            return Ok(None);
        }
        let first_start_or_reset = row.as_ref().is_none_or(|row| row.claimed_at.is_some());
        let boot_id = now.boot.map(|boot| boot.boot_id);
        let controller_restarted =
            boot_id.is_some() && row.is_some_and(|row| row.boot_id != boot_id);
        if !first_start_or_reset && !controller_restarted {
            return Ok(None);
        }
        let expires_at = open_on(conn, now)?;
        if !first_start_or_reset {
            audit_opening_on(
                conn,
                "controller_restart",
                "opened the Claim window after a Controller restart",
                expires_at,
            )?;
        }
        Ok(Some(expires_at))
    })
    .await
}

pub async fn open_from_host(
    pool: &DbPool,
    controller_id: &str,
    now: HostTime,
) -> Result<OpenOutcome, String> {
    let controller_id = controller_id.to_string();
    interact(pool, move |conn| {
        locked_window(conn)?;
        if !registered_on(conn, &controller_id)? {
            return Ok(OpenOutcome::Unregistered);
        }
        if member_count(conn)? > 0 {
            return Ok(OpenOutcome::AlreadyClaimed(status_on(conn, now)?));
        }
        let expires_at = open_on(conn, now)?;
        audit_opening_on(
            conn,
            "host",
            "opened the Claim window from the host",
            expires_at,
        )?;
        Ok(OpenOutcome::Opened { expires_at })
    })
    .await
}

pub(crate) fn claim_first_owner_on(
    conn: &mut Conn,
    account: &AccountIdentity,
    now: HostTime,
) -> Result<ClaimOutcome, ClaimError> {
    let email = normalize_email(&account.email).map_err(ClaimError::InvalidEmail)?;
    let subject = account.subject.trim().to_string();
    let display_name = account
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    let row = locked_window(conn)?;
    if member_count(conn)? > 0 {
        return Ok(ClaimOutcome::AlreadyClaimed);
    }
    if row.and_then(|row| row.open_until(now)).is_none() {
        return Ok(ClaimOutcome::WindowClosed);
    }
    let member = diesel::insert_into(members::table)
        .values(NewMember {
            user_id: Some(&subject),
            email: &email,
            display_name: display_name.as_deref(),
            role: "owner",
            status: "active",
        })
        .get_result::<Member>(conn)?;
    diesel::update(claim_window::table)
        .set((
            claim_window::claimed_at.eq(Some(now.wall)),
            claim_window::claimed_email.eq(Some(&email)),
        ))
        .execute(conn)?;
    audit::insert_on(
        conn,
        &AuditWrite {
            kind: AuditKind::ClaimWindow,
            actor_user_id: Some(subject.clone()),
            summary: format!("claimed the Home as first Owner {email}"),
            detail: serde_json::json!({
                "action": "first_owner_claim",
                "memberId": member.id,
                "email": email,
                "role": "owner",
            }),
        },
    )?;
    Ok(ClaimOutcome::Claimed(member))
}

#[derive(Debug)]
pub(crate) enum ClaimError {
    InvalidEmail(String),
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for ClaimError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration as StdDuration;

    use serde_json::Value;

    use super::*;
    use crate::db::schema::{audit_records, settings};
    use crate::test_support::{clear_memberships, host_time};

    const CONTROLLER_ID: &str = "nemu_00000000feedbeef";
    const BOOT: Uuid = Uuid::from_u128(1);
    const NEXT_BOOT: Uuid = Uuid::from_u128(2);

    async fn on_db<T: Send + 'static>(
        pool: &DbPool,
        work: impl FnOnce(&mut Conn) -> Result<T, anyhow::Error> + Send + 'static,
    ) -> T {
        interact(pool, work).await.unwrap()
    }

    async fn unregistered() -> DbPool {
        let pool = nemu_db::test_pool();
        clear_memberships(&pool).await;
        on_db(&pool, |conn| {
            diesel::delete(claim_window::table).execute(conn)?;
            diesel::delete(settings::table.find(REGISTERED_CONTROLLER_ID_SETTING)).execute(conn)?;
            Ok(())
        })
        .await;
        pool
    }

    async fn unclaimed() -> DbPool {
        let pool = unregistered().await;
        on_db(&pool, |conn| {
            set_string(conn, REGISTERED_CONTROLLER_ID_SETTING, CONTROLLER_ID)
                .map_err(anyhow::Error::msg)
        })
        .await;
        pool
    }

    fn installed() -> DateTime<Utc> {
        chrono::SubsecRound::trunc_subsecs(Utc::now(), 0)
    }

    const fn minutes(minutes: u64) -> StdDuration {
        StdDuration::from_secs(minutes * 60)
    }

    async fn start_core(pool: &DbPool, now: HostTime) -> Option<DateTime<Utc>> {
        open_on_boot(pool, CONTROLLER_ID, now).await.unwrap()
    }

    async fn claim(pool: &DbPool, now: HostTime) -> ClaimOutcome {
        on_db(pool, move |conn| {
            let account = AccountIdentity {
                subject: "owner-1".into(),
                email: "owner@example.com".into(),
                display_name: None,
            };
            claim_first_owner_on(conn, &account, now).map_err(|error| anyhow::anyhow!("{error:?}"))
        })
        .await
    }

    async fn last_audited_opening(pool: &DbPool) -> Value {
        on_db(pool, |conn| {
            Ok(audit_records::table
                .filter(audit_records::kind.eq("claim_window"))
                .order(audit_records::created_at.desc())
                .select(audit_records::detail)
                .first::<Value>(conn)?)
        })
        .await
    }

    fn opening(source: &str, expires_at: DateTime<Utc>) -> Value {
        serde_json::json!({
            "action": "open_claim_window",
            "source": source,
            "expiresAt": timestamp(expires_at),
        })
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_first_start_opens_the_window() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = installed();

        let expires_at = start_core(&pool, host_time(start, Some(BOOT))).await;

        assert_eq!(expires_at, Some(start + Duration::minutes(30)));
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_service_restart_leaves_a_closed_window_closed() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        let later = start.after(minutes(31));

        assert_eq!(start_core(&pool, later).await, None);

        assert_eq!(status(&pool, later).await.unwrap(), ClaimStatus::Closed);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_controller_restart_opens_one_fresh_window_and_records_why() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = installed();
        start_core(&pool, host_time(start, Some(BOOT))).await;
        let restarted = host_time(start + Duration::hours(2), Some(NEXT_BOOT));
        let expires_at = restarted.wall + Duration::minutes(30);

        assert_eq!(start_core(&pool, restarted).await, Some(expires_at));

        assert_eq!(
            status(&pool, restarted).await.unwrap(),
            ClaimStatus::Open { expires_at }
        );
        assert_eq!(
            last_audited_opening(&pool).await,
            opening("controller_restart", expires_at)
        );
        assert_eq!(
            start_core(&pool, restarted.after(minutes(31))).await,
            None,
            "a Core that restarts in the same boot"
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_controller_restart_never_opens_a_claimed_controller() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        assert!(matches!(
            claim(&pool, start).await,
            ClaimOutcome::Claimed(_)
        ));
        let restarted = host_time(start.wall + Duration::hours(2), Some(NEXT_BOOT));

        assert_eq!(start_core(&pool, restarted).await, None);

        assert_eq!(
            status(&pool, restarted).await.unwrap(),
            ClaimStatus::Claimed {
                email: Some("owner@example.com".into())
            }
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn without_a_boot_id_only_the_first_start_opens_the_window() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = installed();

        assert!(start_core(&pool, host_time(start, None)).await.is_some());
        assert_eq!(
            start_core(&pool, host_time(start + Duration::hours(2), None)).await,
            None
        );

        start_core(&pool, host_time(start + Duration::hours(3), Some(BOOT))).await;
        assert_eq!(
            start_core(&pool, host_time(start + Duration::hours(5), None)).await,
            None,
            "the boot ID was readable before"
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_host_command_opens_the_window_until_the_next_controller_restart() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        let asked = start.after(minutes(60));
        let expires_at = asked.wall + Duration::minutes(30);

        let opened = open_from_host(&pool, CONTROLLER_ID, asked).await.unwrap();

        assert_eq!(opened, OpenOutcome::Opened { expires_at });
        assert_eq!(
            last_audited_opening(&pool).await,
            opening("host", expires_at)
        );
        let later = asked.after(minutes(60));
        assert_eq!(start_core(&pool, later).await, None);
        let restarted = host_time(later.wall, Some(NEXT_BOOT));
        assert!(start_core(&pool, restarted).await.is_some());
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_window_opened_at_registration_stays_closed_until_a_controller_restart() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unregistered().await;
        let start = host_time(installed(), Some(BOOT));
        assert_eq!(start_core(&pool, start).await, None);
        assert!(
            record_registration(&pool, CONTROLLER_ID, start)
                .await
                .unwrap()
                .is_some()
        );
        let later = start.after(minutes(60));

        assert_eq!(start_core(&pool, later).await, None);
        let restarted = host_time(later.wall, Some(NEXT_BOOT));
        assert!(start_core(&pool, restarted).await.is_some());
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_window_lasts_30_minutes_when_network_time_moves_an_old_clock_forward() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        let corrected = start.after(minutes(10)).with_clock_moved(Duration::days(1));
        let open = ClaimStatus::Open {
            expires_at: corrected.wall + Duration::minutes(20),
        };

        assert_eq!(status(&pool, corrected).await.unwrap(), open);
        let last_minute = corrected.after(minutes(19));
        assert_eq!(status(&pool, last_minute).await.unwrap(), open);
        assert!(
            may_open_link(&pool, "stranger-1", None, last_minute)
                .await
                .unwrap()
        );

        let over = corrected.after(minutes(20));
        assert_eq!(status(&pool, over).await.unwrap(), ClaimStatus::Closed);
        assert!(matches!(
            claim(&pool, over).await,
            ClaimOutcome::WindowClosed
        ));
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_first_owner_claims_after_network_time_moves_an_old_clock_forward() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;

        let outcome = claim(&pool, start.with_clock_moved(Duration::days(1))).await;

        assert!(matches!(outcome, ClaimOutcome::Claimed(_)));
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_clock_moved_backward_does_not_extend_the_window() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        let corrected = start.with_clock_moved(-Duration::days(1));

        assert_eq!(
            status(&pool, corrected).await.unwrap(),
            ClaimStatus::Open {
                expires_at: corrected.wall + Duration::minutes(30),
            }
        );
        assert_eq!(
            status(&pool, corrected.after(minutes(30))).await.unwrap(),
            ClaimStatus::Closed
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_service_restart_after_a_clock_correction_leaves_the_window_as_it_was() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        start_core(&pool, start).await;
        let corrected = start.after(minutes(10)).with_clock_moved(Duration::days(1));

        assert_eq!(start_core(&pool, corrected).await, None);

        assert_eq!(
            status(&pool, corrected).await.unwrap(),
            ClaimStatus::Open {
                expires_at: corrected.wall + Duration::minutes(20),
            }
        );
        assert_eq!(
            status(&pool, corrected.after(minutes(20))).await.unwrap(),
            ClaimStatus::Closed
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_wall_clock_decides_when_the_time_since_start_cannot() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = unclaimed().await;
        let start = host_time(installed(), Some(BOOT));
        let expires_at = start_core(&pool, start).await.unwrap();

        for boot_id in [None, Some(NEXT_BOOT)] {
            let before = host_time(expires_at - Duration::minutes(1), boot_id);
            assert_eq!(
                status(&pool, before).await.unwrap(),
                ClaimStatus::Open { expires_at }
            );
            assert_eq!(
                status(&pool, host_time(expires_at, boot_id)).await.unwrap(),
                ClaimStatus::Closed
            );
        }
    }

    #[test]
    fn status_lines_start_with_a_stable_word() {
        let at = DateTime::parse_from_rfc3339("2026-11-29T12:30:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            ClaimStatus::Claimed {
                email: Some("owner@example.com".into())
            }
            .to_string(),
            "claimed by owner@example.com"
        );
        assert_eq!(
            ClaimStatus::Open { expires_at: at }.to_string(),
            "open until 2026-11-29T12:30:00Z"
        );
        assert_eq!(
            ClaimStatus::Closed.to_string(),
            "closed: the Claim window has closed. Unplug the Controller, wait ten seconds, plug it in again, then try again."
        );
    }
}
