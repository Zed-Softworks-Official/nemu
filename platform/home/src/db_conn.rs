//! Running database work on a pooled connection, off the async runtime.

use diesel::{PgConnection, QueryResult};

use crate::error::{Error, Result};
use crate::state::{DbPool, Home};

/// Runs `run` on a connection from `pool`. A pool or interact failure is
/// the outer error; `run`'s own result is passed back as it is.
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

/// Runs a query on the Home's database. Every failure is internal.
pub(crate) async fn query<T: Send + 'static>(
    home: &Home,
    run: impl FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    interact(&home.db, run)
        .await
        .map_err(Error::internal)?
        .map_err(|e| Error::internal(e.to_string()))
}
