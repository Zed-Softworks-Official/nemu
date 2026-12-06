//! The Claim window and the First-Owner claim (ADR-0039).
//!
//! An unclaimed Controller accepts its first Owner only while its Claim
//! window is open. The window opens at the Controller's first registration
//! with Convex when the Home has no Members, on boot after an OS-level reset
//! has removed every Member, and from the host with `nemu-core claim open`.
//! It never opens before the first registration (ADR-0041). It closes at the first claim, or
//! [`CLAIM_WINDOW`] after it opened. The state is one `claim_window` row.
//!
//! Only the host sees who claimed the Home ([`ClaimStatus`]). Unauthenticated
//! LAN endpoints get [`is_claimable`] and nothing more.

use std::fmt;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use diesel::prelude::*;

use crate::account_proof::AccountIdentity;
use crate::audit::{self, AuditKind, AuditWrite};
use crate::db::models::{Member, NewMember};
use crate::db::schema::{claim_window, members};
use crate::identity::{self, REGISTERED_CONTROLLER_ID_SETTING, set_string};
use crate::pairing::members::normalize_email;
use crate::state::DbPool;

/// How long a Claim window stays open.
pub(crate) const CLAIM_WINDOW: Duration = Duration::minutes(30);

/// The host command that reopens the window, as Owners are told to run it.
pub(crate) const OPEN_COMMAND: &str = "nemu-core claim open";

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = claim_window)]
#[diesel(check_for_backend(diesel::pg::Pg))]
struct WindowRow {
    expires_at: DateTime<Utc>,
    claimed_at: Option<DateTime<Utc>>,
    claimed_email: Option<String>,
}

impl WindowRow {
    fn is_open(&self, now: DateTime<Utc>) -> bool {
        self.claimed_at.is_none() && now < self.expires_at
    }
}

/// Whether the Home is claimed, as the host sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimStatus {
    /// The Home has Members. `email` is the Account that claimed it, or the
    /// earliest Owner for a Home set up before the Claim window existed.
    Claimed { email: Option<String> },
    /// No Members, and a First-Owner claim is accepted until `expires_at`.
    Open { expires_at: DateTime<Utc> },
    /// No Members, and no claim is accepted until the host reopens the window.
    Closed,
}

fn timestamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// One line for `nemu-core claim status`. The first word (`claimed`, `open`
/// or `closed`) is stable, so the installer can poll it.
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
                "closed: the Claim window has closed. Run `{OPEN_COMMAND}` to reopen it."
            ),
        }
    }
}

/// What a host `claim open` did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenOutcome {
    Opened {
        expires_at: DateTime<Utc>,
    },
    /// The Home already has Members. An OS-level reset undoes a claim.
    AlreadyClaimed(ClaimStatus),
    /// The Controller hasn't registered with Convex yet (ADR-0041).
    Unregistered,
}

/// What a First-Owner claim did.
#[derive(Debug)]
pub(crate) enum ClaimOutcome {
    /// The Account is the first Owner and the window is closed.
    Claimed(Member),
    /// The Home has no Members and its window is closed or expired.
    WindowClosed,
    /// The Home has Members now, so the claim is no claim at all.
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

fn status_on(conn: &mut Conn, now: DateTime<Utc>) -> QueryResult<ClaimStatus> {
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
    Ok(match row {
        Some(row) if row.is_open(now) => ClaimStatus::Open {
            expires_at: row.expires_at,
        },
        _ => ClaimStatus::Closed,
    })
}

/// Opens (or reopens) the window from `now`. The caller holds the row lock.
fn open_on(conn: &mut Conn, now: DateTime<Utc>) -> QueryResult<DateTime<Utc>> {
    let expires_at = now + CLAIM_WINDOW;
    diesel::insert_into(claim_window::table)
        .values((
            claim_window::id.eq(true),
            claim_window::opened_at.eq(now),
            claim_window::expires_at.eq(expires_at),
        ))
        .on_conflict(claim_window::id)
        .do_update()
        .set((
            claim_window::opened_at.eq(now),
            claim_window::expires_at.eq(expires_at),
            claim_window::claimed_at.eq(None::<DateTime<Utc>>),
            claim_window::claimed_email.eq(None::<String>),
        ))
        .execute(conn)?;
    Ok(expires_at)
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

pub async fn status(pool: &DbPool, now: DateTime<Utc>) -> Result<ClaimStatus, String> {
    interact(pool, move |conn| Ok(status_on(conn, now)?)).await
}

/// Whether a First-Owner claim would be accepted now. This is all an
/// unauthenticated caller may learn about the claim.
pub async fn is_claimable(pool: &DbPool, now: DateTime<Utc>) -> Result<bool, String> {
    Ok(matches!(status(pool, now).await?, ClaimStatus::Open { .. }))
}

/// Whether Core answers a Local link offer from the Account `subject`, whose
/// Convex-verified email is `email` (ADR-0044). A claimed Home answers only
/// an Account with a Membership in it or a pending Invitation to it; an
/// unclaimed one answers anyone while its Claim window is open, and nobody
/// otherwise.
pub async fn may_open_link(
    pool: &DbPool,
    subject: &str,
    email: Option<&str>,
    now: DateTime<Utc>,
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

/// After Convex accepted a registration: the first one for this Controller
/// ID records that it is registered and opens the window of a Home with no
/// Members, so its 30 minutes start now. Returns the expiry when it opened
/// one.
pub async fn record_registration(
    pool: &DbPool,
    controller_id: &str,
    now: DateTime<Utc>,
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

/// At boot, once registered: reopens the window when the Home has no
/// Members and its window was claimed by Members an OS-level reset has since
/// removed, or was never opened. Returns the expiry when it opened one.
pub async fn open_on_boot(
    pool: &DbPool,
    controller_id: &str,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, String> {
    let controller_id = controller_id.to_string();
    interact(pool, move |conn| {
        let row = locked_window(conn)?;
        if !registered_on(conn, &controller_id)? || member_count(conn)? > 0 {
            return Ok(None);
        }
        let first_boot_or_reset = row.is_none_or(|row| row.claimed_at.is_some());
        if !first_boot_or_reset {
            return Ok(None);
        }
        Ok(Some(open_on(conn, now)?))
    })
    .await
}

/// `nemu-core claim open`: reopens the window of an unclaimed Home whose
/// Controller has registered, and records that the host opened it.
pub async fn open_from_host(
    pool: &DbPool,
    controller_id: &str,
    now: DateTime<Utc>,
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
        audit::insert_on(
            conn,
            &AuditWrite {
                kind: AuditKind::ClaimWindow,
                actor_user_id: None,
                summary: "opened the Claim window from the host".to_string(),
                detail: serde_json::json!({
                    "action": "open_claim_window",
                    "source": "host",
                    "expiresAt": timestamp(expires_at),
                }),
            },
        )?;
        Ok(OpenOutcome::Opened { expires_at })
    })
    .await
}

/// Step 1 of authority resolution, inside the caller's transaction: the
/// Account becomes the first Owner if the Home has no Members and its window
/// is open, and the window closes. The row lock makes two racing claims
/// resolve to one Owner. The caller binds the Owner's Access Client in the
/// same transaction, so a failed bind leaves the Home unclaimed and its
/// window open.
pub(crate) fn claim_first_owner_on(
    conn: &mut Conn,
    account: &AccountIdentity,
    now: DateTime<Utc>,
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
    if !row.is_some_and(|row| row.is_open(now)) {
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
            claim_window::claimed_at.eq(Some(now)),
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
    use super::*;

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
        assert!(
            ClaimStatus::Closed
                .to_string()
                .starts_with("closed: the Claim window has closed. Run `nemu-core claim open`")
        );
    }
}
