use diesel::dsl::sql;
use diesel::prelude::*;
use diesel::sql_types::{BigInt, Bool, Nullable, Text};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::models::{AccessClient, Member};
use crate::db::schema::{access_client_tombstones, access_clients, members};
use crate::relay_crypto::envelope::AccessClientStatus;
use crate::relay_crypto::replay::ReplayWindow;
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

#[derive(Debug, Clone)]
pub struct AccessClientLookup {
    pub status: AccessClientStatus,
    pub client: Option<(AccessClient, Member)>,
    pub window: ReplayWindow,
    pub identity_epoch: u64,
}

const IDENTITY_EPOCH_SQL: &str = "(SELECT COALESCE(s.value->>'value', s.value #>> '{}') \
     FROM settings s WHERE s.key = 'identity_epoch')";

fn refused_on(
    conn: &mut PgConnection,
    status: AccessClientStatus,
) -> QueryResult<AccessClientLookup> {
    let stored = diesel::select(sql::<Nullable<Text>>(IDENTITY_EPOCH_SQL)).get_result(conn)?;
    Ok(refused(status, stored))
}

fn refused(status: AccessClientStatus, identity_epoch: Option<String>) -> AccessClientLookup {
    AccessClientLookup {
        status,
        client: None,
        window: ReplayWindow::default(),
        identity_epoch: crate::identity::parse_identity_epoch(identity_epoch),
    }
}

pub(crate) fn authenticate_access_client_on(
    conn: &mut PgConnection,
    access_client_id: &str,
) -> QueryResult<AccessClientLookup> {
    let Ok(id) = Uuid::parse_str(access_client_id) else {
        return refused_on(conn, AccessClientStatus::Unknown);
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
            sql::<Nullable<BigInt>>(
                "(SELECT w.highest FROM relay_replay_windows w \
                 WHERE w.access_client_id = access_clients.id)",
            ),
            sql::<Nullable<BigInt>>(
                "(SELECT w.seen FROM relay_replay_windows w \
                 WHERE w.access_client_id = access_clients.id)",
            ),
            sql::<Nullable<Text>>(IDENTITY_EPOCH_SQL),
        ))
        .first::<(
            AccessClient,
            Member,
            bool,
            Option<i64>,
            Option<i64>,
            Option<String>,
        )>(conn)
        .optional()?;
    let Some((access_client, member, tombstoned, highest, seen, epoch)) = found else {
        let (tombstoned, epoch) = diesel::select((
            diesel::dsl::exists(access_client_tombstones::table.find(id)),
            sql::<Nullable<Text>>(IDENTITY_EPOCH_SQL),
        ))
        .get_result::<(bool, Option<String>)>(conn)?;
        return Ok(refused(
            if tombstoned {
                AccessClientStatus::Tombstoned
            } else {
                AccessClientStatus::Unknown
            },
            epoch,
        ));
    };
    if tombstoned {
        return Ok(refused(AccessClientStatus::Tombstoned, epoch));
    }
    let Ok(signing_key) = <[u8; 32]>::try_from(access_client.signing_key.as_slice()) else {
        return Ok(refused(AccessClientStatus::Unknown, epoch));
    };
    Ok(AccessClientLookup {
        status: AccessClientStatus::Active { signing_key },
        client: Some((access_client, member)),
        window: ReplayWindow::stored(highest.unwrap_or(0), seen.unwrap_or(0)),
        identity_epoch: crate::identity::parse_identity_epoch(epoch),
    })
}

pub async fn authenticate_access_client(
    pool: &DbPool,
    access_client_id: &str,
) -> Result<AccessClientLookup, String> {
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
        .map(|lookup| lookup.status)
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
