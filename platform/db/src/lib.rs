//! The Controller's PostgreSQL schema, its models and its migrations.

pub mod models;
pub mod schema;

use diesel_migrations::{EmbeddedMigrations, MigrationHarness, embed_migrations};

/// Every migration, under its original folder name: Diesel records a
/// migration by that name's version prefix, so renaming one would run it
/// again on an existing Controller.
const MIGRATIONS: EmbeddedMigrations = embed_migrations!("migrations");

pub type DbPool = deadpool_diesel::postgres::Pool;

/// Runs every pending migration, then checks the connection answers.
pub fn run_pending_migrations(conn: &mut diesel::PgConnection) -> Result<(), String> {
    conn.run_pending_migrations(MIGRATIONS)
        .map_err(|e| e.to_string())?;
    use diesel::prelude::*;
    diesel::sql_query("SELECT 1")
        .execute(conn)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
pub fn test_pool() -> DbPool {
    use deadpool_diesel::postgres::{Manager, Pool, Runtime};

    let database_url = std::env::var("CAPABILITY_TEST_DATABASE_URL")
        .expect("CAPABILITY_TEST_DATABASE_URL must name the isolated test database");
    let manager = Manager::new(database_url, Runtime::Tokio1);
    Pool::builder(manager).max_size(2).build().unwrap()
}

/// A pool whose every connection attempt fails, for a database that is down.
#[cfg(any(test, feature = "test-support"))]
pub fn unreachable_pool() -> DbPool {
    use deadpool_diesel::postgres::{Manager, Pool, Runtime};

    let manager = Manager::new("postgres://nobody@127.0.0.1:1/none", Runtime::Tokio1);
    Pool::builder(manager).max_size(1).build().unwrap()
}

/// Held by tests that own the Membership and Access Client tables while they
/// run, because rules like the last-Owner check count every row in the Home.
#[cfg(any(test, feature = "test-support"))]
pub static HOME_TABLES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
