use diesel::dsl::sql;
use diesel::prelude::*;
use diesel::sql_types::Bool;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::models::{AccessClient, Member};
use crate::db::schema::{access_client_tombstones, access_clients, members};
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

pub type AuthenticatedAccessClient = (AccessClientStatus, Option<(AccessClient, Member)>);

pub(crate) fn authenticate_access_client_on(
    conn: &mut PgConnection,
    access_client_id: &str,
) -> QueryResult<AuthenticatedAccessClient> {
    let Ok(id) = Uuid::parse_str(access_client_id) else {
        return Ok((AccessClientStatus::Unknown, None));
    };
    let found = access_clients::table
        .inner_join(members::table)
        .filter(access_clients::id.eq(id))
        .select((
            AccessClient::as_select(),
            Member::as_select(),
            sql::<Bool>(
                "EXISTS (SELECT 1 FROM access_client_tombstones t \
                 WHERE t.access_client_id = access_clients.id \
                 OR t.signing_key = access_clients.signing_key \
                 OR t.encryption_key = access_clients.encryption_key)",
            ),
        ))
        .first::<(AccessClient, Member, bool)>(conn)
        .optional()?;
    let Some((access_client, member, tombstoned)) = found else {
        let tombstoned = diesel::select(diesel::dsl::exists(
            access_client_tombstones::table.find(id),
        ))
        .get_result::<bool>(conn)?;
        let status = if tombstoned {
            AccessClientStatus::Tombstoned
        } else {
            AccessClientStatus::Unknown
        };
        return Ok((status, None));
    };
    if tombstoned {
        return Ok((AccessClientStatus::Tombstoned, None));
    }
    match <[u8; 32]>::try_from(access_client.signing_key.as_slice()) {
        Ok(signing_key) => Ok((
            AccessClientStatus::Active { signing_key },
            Some((access_client, member)),
        )),
        Err(_) => Ok((AccessClientStatus::Unknown, None)),
    }
}

pub async fn authenticate_access_client(
    pool: &DbPool,
    access_client_id: &str,
) -> Result<AuthenticatedAccessClient, String> {
    let access_client_id = access_client_id.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| authenticate_access_client_on(conn, &access_client_id))
        .await
        .map_err(|e| format!("db interact error: {e}"))?
        .map_err(|e| format!("access client lookup failed: {e}"))
}

pub async fn access_client_status(
    pool: &DbPool,
    access_client_id: &str,
) -> Result<AccessClientStatus, String> {
    authenticate_access_client(pool, access_client_id)
        .await
        .map(|(status, _)| status)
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
