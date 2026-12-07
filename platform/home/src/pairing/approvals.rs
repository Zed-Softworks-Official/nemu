//! Access Client approval (ADR-0039, NEM-166). A request asks to pair a new
//! Access Client to an active Membership. Any Access Client of the same
//! Membership can approve or deny, and so can any Owner, over LAN or Relay
//! (`api::approvals`). Pairing on a Local link needs no approval: the
//! Account and LAN presence are the authority. Approval is for a request
//! made over the Relay, which Core does not accept yet.
//!
//! Requests are stored in PostgreSQL (`access_client_approvals`), so they
//! survive a restart. Each is pending for [`APPROVAL_TTL`], then expires. A
//! Membership has at most [`MAX_PENDING_PER_MEMBERSHIP`] pending requests.
//! Expiry is applied at the start of every operation here, and by the sweep
//! in [`spawn_expiry_loop`], so each expired request is audited once.
//!
//! The waiting Access Client reads its request by `approval_id`: 256 random
//! bits, its only credential. Approvers see it too, since they may decide;
//! the Access grant it collects is bound to keys only the new client holds.
//! The Audit log records the request's non-secret `id` instead.
//!
//! Live events go to [`ApprovalHub`]. The LAN WebSocket forwards each one
//! only to eligible approvers (`api::ws`).

use std::sync::Mutex;
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, Utc};
use diesel::prelude::*;
use ed25519_dalek::SigningKey;
use rand::Rng;
use serde::Serialize;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::db::models::Member;
use crate::db::schema::{access_client_approvals, members};
use crate::pairing::access_clients::{
    AccessClientInput, AccessClientInsertError, insert_access_client_on, insert_error,
    keys_in_use_on,
};
use crate::relay_crypto::grant::{AccessGrant, issue_grant};
use crate::relay_crypto::wire::b64url_encode;
use crate::state::Home;

/// How long a request stays pending.
pub const APPROVAL_TTL: Duration = Duration::minutes(5);
/// Pending requests one Membership may hold at once.
pub const MAX_PENDING_PER_MEMBERSHIP: i64 = 3;
/// How long a decided or expired request stays readable by its client.
const DECIDED_RETENTION: Duration = Duration::hours(1);
const SWEEP_INTERVAL: StdDuration = StdDuration::from_secs(15);

/// Live approval events, and the clock approvals run on.
pub struct ApprovalHub {
    events: broadcast::Sender<AccessClientApproval>,
    /// Added to the wall clock. Tests move time forward with it.
    offset: Mutex<Duration>,
}

impl Default for ApprovalHub {
    fn default() -> Self {
        Self {
            events: broadcast::channel(64).0,
            offset: Mutex::new(Duration::zero()),
        }
    }
}

impl ApprovalHub {
    pub fn now(&self) -> DateTime<Utc> {
        Utc::now() + *self.offset.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Moves this Controller's approval clock forward.
    #[cfg(any(test, feature = "test-support"))]
    pub fn advance(&self, by: Duration) {
        *self.offset.lock().unwrap_or_else(|e| e.into_inner()) += by;
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AccessClientApproval> {
        self.events.subscribe()
    }

    fn emit(&self, approvals: impl IntoIterator<Item = AccessClientApproval>) {
        for approval in approvals {
            let _ = self.events.send(approval);
        }
    }
}

/// An approval request as approvers see it (`accessClientApprovalSchema`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccessClientApproval {
    pub approval_id: String,
    pub(crate) membership_id: String,
    pub(crate) email: String,
    pub(crate) label: String,
    pub(crate) created_at: String,
    pub(crate) expires_at: String,
    pub state: String,
}

impl AccessClientApproval {
    /// Whether `approver`'s Membership may see and decide this request.
    pub fn eligible(&self, approver: &Member) -> bool {
        approver.status == "active"
            && (approver.role == "owner" || approver.id.to_string() == self.membership_id)
    }
}

/// What the waiting Access Client reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalStatus {
    Pending {
        expires_at: DateTime<Utc>,
    },
    Approved {
        access_client_id: Uuid,
        membership_id: Uuid,
        grant: String,
    },
    Denied,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Approve,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalError {
    /// The Membership already holds [`MAX_PENDING_PER_MEMBERSHIP`] requests.
    TooManyPending,
    /// No request by this ID, or none the approver may decide.
    NotFound,
    /// The request was already decided or has expired.
    NotPending(String),
    /// The requesting Membership is no longer active.
    MembershipInactive,
    KeysInUse,
    Tombstoned,
    Internal(String),
}

impl From<diesel::result::Error> for ApprovalError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<AccessClientInsertError> for ApprovalError {
    fn from(error: AccessClientInsertError) -> Self {
        match error {
            AccessClientInsertError::KeysInUse => Self::KeysInUse,
            AccessClientInsertError::Tombstoned => Self::Tombstoned,
            AccessClientInsertError::Internal(message) => Self::Internal(message),
        }
    }
}

/// A new request: the requesting Membership and the new Access Client.
#[cfg_attr(not(any(test, feature = "test-support")), allow(dead_code))]
pub(crate) struct NewApproval<'a> {
    pub(crate) member: &'a Member,
    pub(crate) label: &'a str,
    pub(crate) signing_key: [u8; 32],
    pub(crate) encryption_key: [u8; 32],
}

/// The created request, for the pair response.
#[derive(Debug, Clone)]
pub struct CreatedApproval {
    pub approval_id: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = access_client_approvals)]
#[diesel(check_for_backend(diesel::pg::Pg))]
struct Row {
    id: Uuid,
    approval_id: String,
    member_id: Uuid,
    label: String,
    signing_key: Vec<u8>,
    encryption_key: Vec<u8>,
    status: String,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    access_client_id: Option<Uuid>,
    access_grant: Option<String>,
}

#[derive(Insertable)]
#[diesel(table_name = access_client_approvals)]
struct NewRow<'a> {
    id: Uuid,
    approval_id: &'a str,
    member_id: Uuid,
    label: &'a str,
    signing_key: &'a [u8],
    encryption_key: &'a [u8],
    status: &'a str,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

fn view(row: &Row, email: &str) -> AccessClientApproval {
    AccessClientApproval {
        approval_id: row.approval_id.clone(),
        membership_id: row.member_id.to_string(),
        email: email.to_string(),
        label: row.label.clone(),
        created_at: row.created_at.to_rfc3339(),
        expires_at: row.expires_at.to_rfc3339(),
        state: row.status.clone(),
    }
}

#[cfg_attr(not(any(test, feature = "test-support")), allow(dead_code))]
fn new_approval_id() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    b64url_encode(&bytes)
}

fn key(bytes: &[u8]) -> Result<[u8; 32], ApprovalError> {
    bytes
        .try_into()
        .map_err(|_| ApprovalError::Internal("stored key is not 32 bytes".into()))
}

fn member_on(conn: &mut PgConnection, id: Uuid) -> QueryResult<Member> {
    members::table.find(id).first(conn)
}

fn audit_detail(action: &str, row: &Row, extra: serde_json::Value) -> serde_json::Value {
    let mut detail = serde_json::json!({
        "action": action,
        "approvalRef": row.id,
        "memberId": row.member_id,
        "label": row.label,
    });
    if let (Some(detail), Some(extra)) = (detail.as_object_mut(), extra.as_object()) {
        detail.extend(extra.clone());
    }
    detail
}

/// Expires every pending request past its deadline, auditing each once.
fn expire_due_on(
    conn: &mut PgConnection,
    now: DateTime<Utc>,
) -> QueryResult<Vec<AccessClientApproval>> {
    let expired: Vec<Row> = diesel::update(
        access_client_approvals::table
            .filter(access_client_approvals::status.eq("pending"))
            .filter(access_client_approvals::expires_at.le(now)),
    )
    .set((
        access_client_approvals::status.eq("expired"),
        access_client_approvals::decided_at.eq(Some(now)),
    ))
    .returning(Row::as_returning())
    .get_results(conn)?;
    let mut views = Vec::with_capacity(expired.len());
    for row in expired {
        let member = member_on(conn, row.member_id)?;
        audit::insert_on(
            conn,
            &AuditWrite {
                kind: AuditKind::AccessClientApproval,
                actor_user_id: member.user_id.clone(),
                summary: format!("approval for access client {} expired", row.label),
                detail: audit_detail("approval_expired", &row, serde_json::json!({})),
            },
        )?;
        views.push(view(&row, &member.email));
    }
    Ok(views)
}

/// Runs `body` in a transaction after expiring due requests, then emits
/// the expiries and whatever `body` returns as live events.
async fn with_expiry<T, F>(state: &Home, body: F) -> Result<T, ApprovalError>
where
    T: Send + 'static,
    F: FnOnce(
            &mut PgConnection,
            DateTime<Utc>,
        ) -> Result<(T, Option<AccessClientApproval>), ApprovalError>
        + Send
        + 'static,
{
    let now = state.approvals.now();
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| ApprovalError::Internal(format!("db pool error: {e}")))?;
    let (value, changed) = conn
        .interact(move |conn| {
            conn.transaction(|conn| {
                let expired = expire_due_on(conn, now)?;
                let (value, change) = body(conn, now)?;
                Ok::<_, ApprovalError>((value, expired, change))
            })
            .map(|(value, mut expired, change)| {
                expired.extend(change);
                (value, expired)
            })
        })
        .await
        .map_err(|e| ApprovalError::Internal(format!("db interact error: {e}")))??;
    state.approvals.emit(changed);
    Ok(value)
}

/// Creates a pending request for `new.member`, refusing a fourth one.
// Pairing runs only on a Local link, where a Member pairs on their own
// Account, so nothing creates approval requests yet. Pairing over the Relay
// will, so the request path stays (ADR-0039).
#[cfg_attr(not(any(test, feature = "test-support")), allow(dead_code))]
pub(crate) async fn request(
    state: &Home,
    new: NewApproval<'_>,
) -> Result<CreatedApproval, ApprovalError> {
    let member_id = new.member.id;
    let label = new.label.to_string();
    let (signing_key, encryption_key) = (new.signing_key, new.encryption_key);
    let created = with_expiry(state, move |conn, now| {
        // Locking the Membership serializes concurrent requests for it, so
        // the pending count can't be raced past the limit.
        let member: Member = members::table
            .find(member_id)
            .for_update()
            .first(conn)
            .optional()?
            .ok_or(ApprovalError::MembershipInactive)?;
        if member.status != "active" {
            return Err(ApprovalError::MembershipInactive);
        }
        let pending: i64 = access_client_approvals::table
            .filter(access_client_approvals::member_id.eq(member_id))
            .filter(access_client_approvals::status.eq("pending"))
            .count()
            .get_result(conn)?;
        if pending >= MAX_PENDING_PER_MEMBERSHIP {
            return Err(ApprovalError::TooManyPending);
        }
        if keys_in_use_on(conn, &signing_key, &encryption_key)? {
            return Err(ApprovalError::KeysInUse);
        }
        let approval_id = new_approval_id();
        let row: Row = diesel::insert_into(access_client_approvals::table)
            .values(NewRow {
                id: Uuid::new_v4(),
                approval_id: &approval_id,
                member_id,
                label: &label,
                signing_key: &signing_key,
                encryption_key: &encryption_key,
                status: "pending",
                created_at: now,
                expires_at: now + APPROVAL_TTL,
            })
            .returning(Row::as_returning())
            .get_result(conn)?;
        audit::insert_on(
            conn,
            &AuditWrite {
                kind: AuditKind::AccessClientApproval,
                actor_user_id: member.user_id.clone(),
                summary: format!("requested approval for access client {label}"),
                detail: audit_detail("approval_requested", &row, serde_json::json!({})),
            },
        )?;
        let created = CreatedApproval {
            approval_id: row.approval_id.clone(),
            expires_at: row.expires_at,
        };
        Ok((created, Some(view(&row, &member.email))))
    })
    .await?;
    Ok(created)
}

/// The request's status, read by its `approval_id`.
pub async fn status(state: &Home, approval_id: &str) -> Result<ApprovalStatus, ApprovalError> {
    let approval_id = approval_id.to_string();
    let status = with_expiry(state, move |conn, _| {
        let row: Row = access_client_approvals::table
            .filter(access_client_approvals::approval_id.eq(approval_id))
            .select(Row::as_select())
            .first(conn)
            .optional()?
            .ok_or(ApprovalError::NotFound)?;
        let status = match row.status.as_str() {
            "pending" => ApprovalStatus::Pending {
                expires_at: row.expires_at,
            },
            "approved" => ApprovalStatus::Approved {
                access_client_id: row
                    .access_client_id
                    .ok_or_else(|| ApprovalError::Internal("approved without a client".into()))?,
                membership_id: row.member_id,
                grant: row
                    .access_grant
                    .ok_or_else(|| ApprovalError::Internal("approved without a grant".into()))?,
            },
            "denied" => ApprovalStatus::Denied,
            _ => ApprovalStatus::Expired,
        };
        Ok((status, None))
    })
    .await?;
    Ok(status)
}

/// Pending requests `approver` may decide: every Membership's for an Owner,
/// else the approver's own Membership's.
pub(crate) async fn list_pending(
    state: &Home,
    approver: &Member,
) -> Result<Vec<AccessClientApproval>, ApprovalError> {
    let approver = approver.clone();
    let approvals = with_expiry(state, move |conn, _| {
        let mut query = access_client_approvals::table
            .inner_join(members::table)
            .filter(access_client_approvals::status.eq("pending"))
            .into_boxed();
        if approver.role != "owner" {
            query = query.filter(access_client_approvals::member_id.eq(approver.id));
        }
        let rows: Vec<(Row, String)> = query
            .order(access_client_approvals::created_at.asc())
            .select((Row::as_select(), members::email))
            .load(conn)?;
        let approvals = rows
            .iter()
            .map(|(row, email)| view(row, email))
            .filter(|approval| approval.eligible(&approver))
            .collect();
        Ok((approvals, None))
    })
    .await?;
    Ok(approvals)
}

/// Approves or denies a pending request. Approval binds the new Access
/// Client and issues its Access grant in the same transaction.
pub(crate) async fn decide(
    state: &Home,
    approver: &Member,
    approver_access_client_id: Uuid,
    approval_id: &str,
    decision: Decision,
) -> Result<AccessClientApproval, ApprovalError> {
    let approver = approver.clone();
    let approval_id = approval_id.to_string();
    let controller_id = state.identity.controller_id.clone();
    let controller_key: SigningKey = state.identity.keypair.signing_key.clone();
    let decided = with_expiry(state, move |conn, now| {
        let row: Row = access_client_approvals::table
            .filter(access_client_approvals::approval_id.eq(&approval_id))
            .for_update()
            .select(Row::as_select())
            .first(conn)
            .optional()?
            .ok_or(ApprovalError::NotFound)?;
        let requester: Member = members::table
            .find(row.member_id)
            .for_update()
            .first(conn)?;
        // A request the approver may not decide is not one they can see.
        if !view(&row, &requester.email).eligible(&approver) {
            return Err(ApprovalError::NotFound);
        }
        if row.status != "pending" {
            return Err(ApprovalError::NotPending(row.status));
        }
        let decided_by = serde_json::json!({
            "approverAccessClientId": approver_access_client_id,
            "approverMemberId": approver.id,
        });

        let decided: Row = match decision {
            Decision::Deny => {
                let decided: Row = diesel::update(access_client_approvals::table.find(row.id))
                    .set((
                        access_client_approvals::status.eq("denied"),
                        access_client_approvals::decided_at.eq(Some(now)),
                        access_client_approvals::decided_by_access_client_id
                            .eq(Some(approver_access_client_id)),
                    ))
                    .returning(Row::as_returning())
                    .get_result(conn)?;
                audit::insert_on(
                    conn,
                    &AuditWrite {
                        kind: AuditKind::AccessClientApproval,
                        actor_user_id: approver.user_id.clone(),
                        summary: format!("denied access client {}", row.label),
                        detail: audit_detail("approval_denied", &row, decided_by),
                    },
                )?;
                decided
            }
            Decision::Approve => {
                if requester.status != "active" {
                    return Err(ApprovalError::MembershipInactive);
                }
                let access_client_id = Uuid::new_v4();
                let signing_key = key(&row.signing_key)?;
                let encryption_key = key(&row.encryption_key)?;
                insert_access_client_on(
                    conn,
                    &AccessClientInput {
                        id: access_client_id,
                        member_id: row.member_id,
                        label: row.label.clone(),
                        signing_key,
                        encryption_key,
                    },
                )
                .map_err(|error| ApprovalError::from(insert_error(error)))?;
                let grant = issue_grant(
                    &AccessGrant {
                        controller_id: controller_id.clone(),
                        access_client_id: access_client_id.to_string(),
                        membership_id: row.member_id.to_string(),
                        signing_key,
                        encryption_key,
                        issued_at: now.timestamp().max(0) as u64,
                    },
                    &controller_key,
                );
                let decided: Row = diesel::update(access_client_approvals::table.find(row.id))
                    .set((
                        access_client_approvals::status.eq("approved"),
                        access_client_approvals::decided_at.eq(Some(now)),
                        access_client_approvals::decided_by_access_client_id
                            .eq(Some(approver_access_client_id)),
                        access_client_approvals::access_client_id.eq(Some(access_client_id)),
                        access_client_approvals::access_grant.eq(Some(grant)),
                    ))
                    .returning(Row::as_returning())
                    .get_result(conn)?;
                audit::insert_on(
                    conn,
                    &AuditWrite {
                        kind: AuditKind::AccessClientApproval,
                        actor_user_id: approver.user_id.clone(),
                        summary: format!("approved access client {}", row.label),
                        detail: audit_detail(
                            "approval_approved",
                            &row,
                            serde_json::json!({
                                "accessClientId": access_client_id,
                                "approverAccessClientId": approver_access_client_id,
                                "approverMemberId": approver.id,
                            }),
                        ),
                    },
                )?;
                // Every pairing path writes this record (`bind_access_client`).
                audit::insert_on(
                    conn,
                    &AuditWrite {
                        kind: AuditKind::AccessClientPaired,
                        actor_user_id: requester.user_id.clone(),
                        summary: format!("paired access client {}", row.label),
                        detail: serde_json::json!({
                            "action": "pair",
                            "label": row.label,
                            "accessClientId": access_client_id,
                            "method": {
                                "approval": {
                                    "approvalRef": row.id,
                                    "approverAccessClientId": approver_access_client_id,
                                },
                            },
                        }),
                    },
                )?;
                decided
            }
        };
        let decided = view(&decided, &requester.email);
        Ok((decided.clone(), Some(decided)))
    })
    .await?;
    Ok(decided)
}

/// Expires due requests and forgets decided ones past their retention.
pub(crate) async fn sweep(state: &Home) -> Result<(), ApprovalError> {
    with_expiry(state, |conn, now| {
        diesel::delete(
            access_client_approvals::table
                .filter(access_client_approvals::status.ne("pending"))
                .filter(access_client_approvals::expires_at.lt(now - DECIDED_RETENTION)),
        )
        .execute(conn)?;
        Ok(((), None))
    })
    .await
}

/// Sweeps on a timer, so approvers see expiries without asking.
pub fn spawn_expiry_loop(state: Home) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        loop {
            tick.tick().await;
            if let Err(error) = sweep(&state).await {
                tracing::warn!(?error, "access client approval sweep failed");
            }
        }
    });
}

impl From<ApprovalError> for crate::error::Error {
    fn from(error: ApprovalError) -> Self {
        match error {
            ApprovalError::TooManyPending => crate::error::Error::new(
                crate::error::ErrorKind::TooManyRequests,
                "too_many_pending_approvals",
                "This Membership already has the most pending approval requests. Approve, deny or wait for one first.",
            ),
            ApprovalError::NotFound => crate::error::Error::not_found(
                "approval_not_found",
                "No approval request by this ID",
            ),
            ApprovalError::NotPending(state) => crate::error::Error::conflict(
                "approval_not_pending",
                format!("This approval request is already {state}"),
            )
            .with_details(Some(serde_json::json!({ "state": state }))),
            ApprovalError::MembershipInactive => crate::error::Error::forbidden(
                "inactive_membership",
                "This Membership is not active",
            ),
            ApprovalError::KeysInUse => crate::error::Error::conflict(
                "access_client_keys_in_use",
                "These keys already belong to an Access Client. Create new keys and pair again.",
            ),
            ApprovalError::Tombstoned => crate::pairing::exchange::tombstoned_keys(),
            ApprovalError::Internal(message) => crate::error::Error::internal(message),
        }
    }
}

/// Pending requests the caller may decide. An Owner's list covers every
/// Membership.
pub async fn list_access_client_approvals(
    state: &crate::Home,
    auth: &crate::caller::AuthenticatedClient,
) -> crate::error::Result<Vec<AccessClientApproval>> {
    let approver = crate::members::require_active_member(state, auth).await?;
    Ok(list_pending(state, &approver).await?)
}

/// Approves or denies a pending request, recording the caller's Access
/// Client as the approver.
pub async fn decide_access_client_approval(
    state: &crate::Home,
    auth: &crate::caller::AuthenticatedClient,
    approval_id: &str,
    decision: Decision,
) -> crate::error::Result<AccessClientApproval> {
    let approver = crate::members::require_active_member(state, auth).await?;
    Ok(decide(
        state,
        &approver,
        auth.access_client_id,
        approval_id,
        decision,
    )
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(id: Uuid, role: &str, status: &str) -> Member {
        Member {
            id,
            user_id: Some("user".into()),
            email: "user@example.com".into(),
            display_name: None,
            role: role.into(),
            status: status.into(),
            created_at: Utc::now(),
        }
    }

    #[test]
    fn only_owners_and_the_requesting_membership_may_see_a_request() {
        let requester = Uuid::new_v4();
        let approval = AccessClientApproval {
            approval_id: new_approval_id(),
            membership_id: requester.to_string(),
            email: "user@example.com".into(),
            label: "new phone".into(),
            created_at: String::new(),
            expires_at: String::new(),
            state: "pending".into(),
        };
        assert!(approval.eligible(&member(requester, "member", "active")));
        assert!(approval.eligible(&member(Uuid::new_v4(), "owner", "active")));
        assert!(!approval.eligible(&member(Uuid::new_v4(), "member", "active")));
        assert!(!approval.eligible(&member(Uuid::new_v4(), "owner", "pending")));
        assert!(!approval.eligible(&member(requester, "member", "pending")));
    }

    #[test]
    fn approval_ids_carry_256_random_bits() {
        let id = new_approval_id();
        assert_eq!(
            crate::relay_crypto::wire::b64url_decode(&id).unwrap().len(),
            32
        );
        assert_ne!(id, new_approval_id());
    }
}
