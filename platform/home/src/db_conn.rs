
use diesel::{PgConnection, QueryResult};

use crate::error::{Error, Result};
use crate::state::{DbPool, Home};

pub(crate) async fn interact<T: Send + 'static>(
    pool: &DbPool,
    run: impl FnOnce(&mut PgConnection) -> T + Send + 'static,
) -> std::result::Result<T, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(run)
        .await
        .map_err(|e| format!("db interact error: {e}"))
}

pub(crate) async fn query<T: Send + 'static>(
    home: &Home,
    run: impl FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    interact(&home.db, run)
        .await
        .map_err(Error::internal)?
        .map_err(|e| Error::internal(e.to_string()))
}
