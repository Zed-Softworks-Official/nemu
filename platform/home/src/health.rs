use crate::state::Home;

pub fn overall_status(db: bool, mqtt: bool) -> &'static str {
    if db && mqtt {
        "ok"
    } else if db {
        "degraded"
    } else {
        "error"
    }
}

pub async fn check_db(state: &Home) -> bool {
    let Ok(conn) = state.db.get().await else {
        return false;
    };
    conn.interact(|conn| {
        use diesel::prelude::*;
        diesel::sql_query("SELECT 1").execute(conn)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .is_some()
}
