//! Access Clients paired with CPace (ADR-0037). Each row binds one Access
//! Client's public keys to one Membership; deleting the Membership deletes
//! its rows. Every deleted row leaves a tombstone (`pairing::tombstones`).

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use uuid::Uuid;

use crate::audit::{self, AuditWrite};
use crate::db::models::{AccessClient, Member, NewAccessClient};
use crate::db::schema::{access_clients, members};
use crate::pairing::tombstones::keys_tombstoned_on;
use crate::state::DbPool;

#[derive(Debug, Clone)]
pub struct AccessClientInput {
    pub id: Uuid,
    pub member_id: Uuid,
    pub label: String,
    pub signing_key: [u8; 32],
    pub encryption_key: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccessClientInsertError {
    /// Another Access Client already holds one of these public keys.
    KeysInUse,
    /// A tombstoned Access Client held one of these public keys.
    Tombstoned,
    Internal(String),
}

pub async fn insert_access_client(
    pool: &DbPool,
    input: AccessClientInput,
    audit: Option<AuditWrite>,
) -> Result<AccessClient, AccessClientInsertError> {
    let conn = pool
        .get()
        .await
        .map_err(|e| AccessClientInsertError::Internal(format!("db pool error: {e}")))?;
    conn.interact(move |conn| {
        conn.transaction(|conn| -> Result<AccessClient, diesel::result::Error> {
            let row = insert_access_client_on(conn, &input)?;
            if let Some(audit) = &audit {
                audit::insert_on(conn, audit)?;
            }
            Ok(row)
        })
        .map_err(insert_error)
    })
    .await
    .map_err(|e| AccessClientInsertError::Internal(format!("db interact error: {e}")))?
}

/// Inserts an Access Client inside the caller's transaction. Tombstoned
/// keys end it with [`diesel::result::Error::RollbackTransaction`], and keys
/// already in use with a unique violation; [`insert_error`] names both.
pub(crate) fn insert_access_client_on(
    conn: &mut PgConnection,
    input: &AccessClientInput,
) -> Result<AccessClient, diesel::result::Error> {
    let row = diesel::insert_into(access_clients::table)
        .values(NewAccessClient {
            id: input.id,
            member_id: input.member_id,
            label: &input.label,
            signing_key: &input.signing_key,
            encryption_key: &input.encryption_key,
        })
        .get_result::<AccessClient>(conn)?;
    // Checked after the insert: if a revocation of the same keys was
    // in flight, the insert waited on the unique index for it to
    // commit, and this read now sees its tombstone.
    if keys_tombstoned_on(conn, &input.signing_key, &input.encryption_key)? {
        return Err(diesel::result::Error::RollbackTransaction);
    }
    Ok(row)
}

/// Names the failure of a transaction that ran [`insert_access_client_on`].
pub(crate) fn insert_error(error: diesel::result::Error) -> AccessClientInsertError {
    match error {
        diesel::result::Error::DatabaseError(
            diesel::result::DatabaseErrorKind::UniqueViolation,
            _,
        ) => AccessClientInsertError::KeysInUse,
        diesel::result::Error::RollbackTransaction => AccessClientInsertError::Tombstoned,
        other => AccessClientInsertError::Internal(other.to_string()),
    }
}

/// Whether an Access Client already holds either of these public keys.
/// Only an approval request checks this before binding (`approvals::request`).
#[cfg_attr(not(any(test, feature = "test-support")), allow(dead_code))]
pub(crate) fn keys_in_use_on(
    conn: &mut PgConnection,
    signing_key: &[u8; 32],
    encryption_key: &[u8; 32],
) -> Result<bool, diesel::result::Error> {
    diesel::select(diesel::dsl::exists(
        access_clients::table.filter(
            access_clients::signing_key
                .eq(signing_key.as_slice())
                .or(access_clients::encryption_key.eq(encryption_key.as_slice())),
        ),
    ))
    .get_result(conn)
}

/// The Access Client and the Membership it belongs to.
pub async fn find_access_client(
    pool: &DbPool,
    id: Uuid,
) -> Result<Option<(AccessClient, Member)>, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        access_clients::table
            .inner_join(members::table)
            .filter(access_clients::id.eq(id))
            .select((AccessClient::as_select(), Member::as_select()))
            .first(conn)
            .optional()
            .map_err(|e| format!("access client lookup failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

/// Records that the Access Client was seen at `at`.
pub async fn touch_access_client(pool: &DbPool, id: Uuid, at: DateTime<Utc>) -> Result<(), String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        diesel::update(access_clients::table.find(id))
            .set(access_clients::last_seen_at.eq(Some(at)))
            .execute(conn)
            .map(|_| ())
            .map_err(|e| format!("access client touch failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

pub(crate) async fn list_access_clients(
    pool: &DbPool,
) -> Result<Vec<(AccessClient, Member)>, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        access_clients::table
            .inner_join(members::table)
            .order(access_clients::created_at.desc())
            .select((AccessClient::as_select(), Member::as_select()))
            .load(conn)
            .map_err(|e| format!("access client list failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

/// Deletes (and so tombstones) one Access Client. Revoking an Owner's
/// Access Client makes the next Backup key generation in the same
/// transaction (ADR-0050); the caller announces it once this returns.
pub(crate) async fn delete_access_client(
    pool: &DbPool,
    controller_id: &str,
    id: Uuid,
    audit: Option<AuditWrite>,
) -> Result<bool, String> {
    let controller_id = controller_id.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        conn.transaction(|conn| -> Result<bool, anyhow::Error> {
            let owner: Option<Member> = access_clients::table
                .inner_join(members::table)
                .filter(access_clients::id.eq(id))
                .select(members::all_columns)
                .first::<Member>(conn)
                .optional()?
                .filter(|member| member.role == "owner" && member.status == "active");
            let deleted = diesel::delete(access_clients::table.find(id)).execute(conn)?;
            if deleted > 0
                && let Some(audit) = &audit
            {
                audit::insert_on(conn, audit)?;
            }
            if deleted > 0 && owner.is_some() {
                crate::backup_key::rotate_on(conn, &controller_id).map_err(anyhow::Error::msg)?;
            }
            Ok(deleted > 0)
        })
        .map_err(|error| error.to_string())
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}
