
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::schema::{access_client_tombstones, access_clients};
use crate::relay_crypto::envelope::AccessClientStatus;
use crate::state::DbPool;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Queryable, Selectable)]
#[diesel(table_name = access_client_tombstones)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub struct ArchivedAccessClientTombstone {
    pub access_client_id: Uuid,
    pub signing_key: Vec<u8>,
    pub encryption_key: Vec<u8>,
    pub revoked_at: chrono::DateTime<chrono::Utc>,
}

pub(crate) fn access_client_status_on(
    conn: &mut PgConnection,
    access_client_id: &str,
) -> QueryResult<AccessClientStatus> {
    let Ok(id) = Uuid::parse_str(access_client_id) else {
        return Ok(AccessClientStatus::Unknown);
    };
    let tombstoned = diesel::select(diesel::dsl::exists(
        access_client_tombstones::table.find(id),
    ))
    .get_result::<bool>(conn)?;
    if tombstoned {
        return Ok(AccessClientStatus::Tombstoned);
    }
    let Some((signing_key, encryption_key)) = access_clients::table
        .find(id)
        .select((access_clients::signing_key, access_clients::encryption_key))
        .first::<(Vec<u8>, Vec<u8>)>(conn)
        .optional()?
    else {
        return Ok(AccessClientStatus::Unknown);
    };
    if keys_tombstoned_on(conn, &signing_key, &encryption_key)? {
        return Ok(AccessClientStatus::Tombstoned);
    }
    match <[u8; 32]>::try_from(signing_key.as_slice()) {
        Ok(signing_key) => Ok(AccessClientStatus::Active { signing_key }),
        Err(_) => Ok(AccessClientStatus::Unknown),
    }
}

pub async fn access_client_status(
    pool: &DbPool,
    access_client_id: &str,
) -> Result<AccessClientStatus, String> {
    let access_client_id = access_client_id.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| access_client_status_on(conn, &access_client_id))
        .await
        .map_err(|e| format!("db interact error: {e}"))?
        .map_err(|e| format!("access client status lookup failed: {e}"))
}

pub(crate) fn keys_tombstoned_on(
    conn: &mut PgConnection,
    signing_key: &[u8],
    encryption_key: &[u8],
) -> QueryResult<bool> {
    diesel::select(diesel::dsl::exists(
        access_client_tombstones::table.filter(
            access_client_tombstones::signing_key
                .eq(signing_key)
                .or(access_client_tombstones::encryption_key.eq(encryption_key)),
        ),
    ))
    .get_result(conn)
}

pub(crate) async fn keys_tombstoned(
    pool: &DbPool,
    signing_key: [u8; 32],
    encryption_key: [u8; 32],
) -> Result<bool, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| keys_tombstoned_on(conn, &signing_key, &encryption_key))
        .await
        .map_err(|e| format!("db interact error: {e}"))?
        .map_err(|e| format!("tombstone lookup failed: {e}"))
}

pub(crate) fn load_tombstones_on(
    conn: &mut PgConnection,
) -> QueryResult<Vec<ArchivedAccessClientTombstone>> {
    access_client_tombstones::table
        .order(access_client_tombstones::access_client_id)
        .select(ArchivedAccessClientTombstone::as_select())
        .load(conn)
}

pub fn restore_tombstones_on(
    conn: &mut PgConnection,
    tombstones: &[ArchivedAccessClientTombstone],
) -> QueryResult<()> {
    for tombstone in tombstones {
        if tombstone.signing_key.len() != 32 || tombstone.encryption_key.len() != 32 {
            return Err(diesel::result::Error::RollbackTransaction);
        }
        diesel::insert_into(access_client_tombstones::table)
            .values((
                access_client_tombstones::access_client_id.eq(tombstone.access_client_id),
                access_client_tombstones::signing_key.eq(&tombstone.signing_key),
                access_client_tombstones::encryption_key.eq(&tombstone.encryption_key),
                access_client_tombstones::revoked_at.eq(tombstone.revoked_at),
            ))
            .on_conflict_do_nothing()
            .execute(conn)?;
        diesel::delete(
            access_clients::table.filter(
                access_clients::id
                    .eq(tombstone.access_client_id)
                    .or(access_clients::signing_key.eq(&tombstone.signing_key))
                    .or(access_clients::encryption_key.eq(&tombstone.encryption_key)),
            ),
        )
        .execute(conn)?;
    }
    Ok(())
}
