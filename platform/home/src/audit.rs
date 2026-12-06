use chrono::{DateTime, Duration, Utc};
use diesel::prelude::*;
use serde_json::Value as JsonValue;

use crate::db::schema::audit_records;
use crate::state::DbPool;

pub(crate) fn retention() -> Duration {
    Duration::days(365)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditKind {
    MembershipChange,
    AccessClientPaired,
    AccessClientRevoked,
    Update,
    /// Restore is not implemented yet. The store accepts the record when it is.
    #[allow(dead_code)]
    Restore,
    DeviceRemoval,
    /// An Automation was created, edited, enabled, disabled or deleted
    /// (NEM-416). The `action` detail says which.
    AutomationChange,
    HistoryBudgetChange,
    HomeMeterDesignation,
    /// A commissioning started over Relay by any Membership (ADR-0034).
    RelayCommissioning,
    RoomDeletion,
    /// An Access Client approval request and its outcome (ADR-0039). The
    /// `action` detail is `approval_requested`, `approval_approved`,
    /// `approval_denied` or `approval_expired`; an approved Access Client
    /// also gets its own `AccessClientPaired` record.
    AccessClientApproval,
    /// The Claim window (ADR-0039): the host opening it
    /// (`open_claim_window`) and the First-Owner claim that closes it
    /// (`first_owner_claim`).
    ClaimWindow,
    /// An Owner set the Home timezone (NEM-415).
    HomeTimezoneChange,
    /// An Owner set or cleared the Home location (NEM-415).
    HomeLocationChange,
    /// An Owner replaced the Recovery Key (NEM-475). The detail names the
    /// Access Client that did it, never the key.
    RecoveryKeyReplacement,
}

impl AuditKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::MembershipChange => "membership_change",
            Self::AccessClientPaired => "access_client_paired",
            Self::AccessClientRevoked => "access_client_revoked",
            Self::Update => "update",
            Self::Restore => "restore",
            Self::DeviceRemoval => "device_removal",
            Self::AutomationChange => "automation_change",
            Self::HistoryBudgetChange => "history_budget_change",
            Self::HomeMeterDesignation => "home_meter_designation",
            Self::RelayCommissioning => "relay_commissioning",
            Self::RoomDeletion => "room_deletion",
            Self::AccessClientApproval => "access_client_approval",
            Self::ClaimWindow => "claim_window",
            Self::HomeTimezoneChange => "home_timezone_change",
            Self::HomeLocationChange => "home_location_change",
            Self::RecoveryKeyReplacement => "recovery_key_replacement",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditWrite {
    pub kind: AuditKind,
    pub actor_user_id: Option<String>,
    pub summary: String,
    pub detail: JsonValue,
}

#[derive(Debug, Clone, Queryable, Selectable)]
#[diesel(table_name = audit_records)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub struct AuditRow {
    pub id: i64,
    pub kind: String,
    pub actor_user_id: Option<String>,
    pub summary: String,
    pub detail: JsonValue,
    pub created_at: DateTime<Utc>,
}

#[derive(Insertable)]
#[diesel(table_name = audit_records)]
struct NewAudit<'a> {
    kind: &'a str,
    actor_user_id: Option<&'a str>,
    summary: &'a str,
    detail: &'a JsonValue,
}

pub(crate) fn authorize_read(role: &str, status: &str) -> Result<(), &'static str> {
    if role == "owner" && status == "active" {
        Ok(())
    } else {
        Err("owner_required")
    }
}

pub(crate) fn insert_on(
    conn: &mut PgConnection,
    event: &AuditWrite,
) -> Result<AuditRow, diesel::result::Error> {
    diesel::insert_into(audit_records::table)
        .values(NewAudit {
            kind: event.kind.as_str(),
            actor_user_id: event.actor_user_id.as_deref(),
            summary: &event.summary,
            detail: &event.detail,
        })
        .returning(AuditRow::as_returning())
        .get_result(conn)
}

pub(crate) async fn record(pool: &DbPool, event: AuditWrite) -> Result<AuditRow, String> {
    let conn = pool.get().await.map_err(|error| error.to_string())?;
    let kind = event.kind.as_str().to_string();
    conn.interact(move |conn| {
        diesel::insert_into(audit_records::table)
            .values(NewAudit {
                kind: &kind,
                actor_user_id: event.actor_user_id.as_deref(),
                summary: &event.summary,
                detail: &event.detail,
            })
            .returning(AuditRow::as_returning())
            .get_result(conn)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

pub async fn list_recent(pool: &DbPool, limit: i64) -> Result<Vec<AuditRow>, String> {
    let conn = pool.get().await.map_err(|error| error.to_string())?;
    conn.interact(move |conn| {
        audit_records::table
            .order(audit_records::created_at.desc())
            .limit(limit)
            .select(AuditRow::as_select())
            .load(conn)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

pub async fn sweep(pool: &DbPool, now: DateTime<Utc>) -> Result<(), String> {
    let cutoff = now - retention();
    let conn = pool.get().await.map_err(|error| error.to_string())?;
    conn.interact(move |conn| {
        diesel::delete(audit_records::table.filter(audit_records::created_at.le(cutoff)))
            .execute(conn)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn members_cannot_read_the_audit_log() {
        assert!(authorize_read("owner", "active").is_ok());
        assert!(authorize_read("member", "active").is_err());
        assert!(authorize_read("owner", "pending").is_err());
    }

    fn pool() -> DbPool {
        crate::db::test_pool()
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn command_audit_diagnostic_audit_survives_restart() {
        let pool = pool();
        let marker = uuid::Uuid::new_v4().to_string();
        let kinds = [
            AuditKind::MembershipChange,
            AuditKind::AccessClientPaired,
            AuditKind::AccessClientRevoked,
            AuditKind::Update,
            AuditKind::DeviceRemoval,
            AuditKind::AccessClientApproval,
            AuditKind::ClaimWindow,
            AuditKind::RecoveryKeyReplacement,
        ];
        for kind in kinds {
            record(
                &pool,
                AuditWrite {
                    kind,
                    actor_user_id: Some("owner-1".into()),
                    summary: format!("{marker} {}", kind.as_str()),
                    detail: serde_json::json!({ "marker": marker, "kind": kind.as_str() }),
                },
            )
            .await
            .unwrap();
        }

        let listed = list_recent(&pool, 50).await.unwrap();
        let mine: Vec<_> = listed
            .iter()
            .filter(|row| row.summary.starts_with(&marker))
            .map(|row| row.kind.as_str())
            .collect();
        assert_eq!(mine.len(), kinds.len());

        let expired = record(
            &pool,
            AuditWrite {
                kind: AuditKind::Restore,
                actor_user_id: Some("owner-1".into()),
                summary: format!("{marker} expired"),
                detail: serde_json::json!({ "marker": marker }),
            },
        )
        .await
        .unwrap();
        let expired_id = expired.id;
        let conn = pool.get().await.unwrap();
        conn.interact(move |conn| {
            diesel::update(audit_records::table.filter(audit_records::id.eq(expired_id)))
                .set(audit_records::created_at.eq(Utc::now() - retention() - Duration::days(1)))
                .execute(conn)
        })
        .await
        .unwrap()
        .unwrap();

        sweep(&pool, Utc::now()).await.unwrap();
        let after = list_recent(&pool, 100).await.unwrap();
        assert!(after.iter().all(|row| row.id != expired_id));
        assert!(
            after
                .iter()
                .any(|row| row.summary.starts_with(&marker) && row.kind == "membership_change")
        );
    }
}
