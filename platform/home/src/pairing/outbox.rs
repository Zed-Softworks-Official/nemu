
use std::future::Future;
use std::time::Duration;

use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::identity::{get_string, identity_epoch_on, set_string};
use crate::state::Home;

const PUBLISH_BATCH: i64 = 32;
const IDLE_POLL: Duration = Duration::from_secs(3);
const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublishOutcome {
    Stored,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConvexDeployment {
    Production,
    Canary,
}

macro_rules! with_published_at {
    ($deployment:expr, $table:ident, |$column:ident| $body:expr) => {
        match $deployment {
            $crate::pairing::outbox::ConvexDeployment::Production => {
                let $column = $table::published_at;
                $body
            }
            $crate::pairing::outbox::ConvexDeployment::Canary => {
                let $column = $table::canary_published_at;
                $body
            }
        }
    };
}
pub(crate) use with_published_at;

pub trait Sink<Signed>: Send + Sync {
    fn publish(
        &self,
        signed: &Signed,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send;
}

pub trait Outbox: Send + Sync + 'static {
    type Pending: Send + 'static;
    type Signed: Serialize + Send + Sync;
    const NAME: &'static str;
    const EPOCH_SETTING: &'static str;

    fn backfill(conn: &mut PgConnection) -> QueryResult<usize>;
    fn pending(
        conn: &mut PgConnection,
        deployment: ConvexDeployment,
        limit: i64,
    ) -> Result<Vec<Self::Pending>, String>;
    fn sequence(pending: &Self::Pending) -> i64;
    fn mark_published(
        conn: &mut PgConnection,
        deployment: ConvexDeployment,
        sequence: i64,
    ) -> QueryResult<usize>;
    fn settle_canary(conn: &mut PgConnection) -> QueryResult<usize>;
    fn sign(state: &Home, identity_epoch: u64, pending: Self::Pending) -> Option<Self::Signed>;
}

fn reconcile_epoch_on<O: Outbox>(conn: &mut PgConnection) -> Result<(u64, usize), String> {
    conn.transaction(|conn| -> Result<(u64, usize), anyhow::Error> {
        let epoch = identity_epoch_on(conn).map_err(anyhow::Error::msg)?;
        let covered = get_string(conn, O::EPOCH_SETTING)
            .map_err(anyhow::Error::msg)?
            .and_then(|value| value.parse::<u64>().ok());
        if covered == Some(epoch) {
            return Ok((epoch, 0));
        }
        let added = O::backfill(conn)?;
        set_string(conn, O::EPOCH_SETTING, &epoch.to_string()).map_err(anyhow::Error::msg)?;
        Ok((epoch, added))
    })
    .map_err(|error| format!("{} outbox reconcile failed: {error}", O::NAME))
}

async fn pending_changes<O: Outbox>(
    state: &Home,
    deployment: ConvexDeployment,
) -> Result<(u64, Vec<O::Pending>), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        let (epoch, added) = reconcile_epoch_on::<O>(conn)?;
        if added > 0 {
            info!(
                outbox = O::NAME,
                identity_epoch = epoch,
                rows = added,
                "enqueued every current row for the identity epoch"
            );
        }
        Ok((epoch, O::pending(conn, deployment, PUBLISH_BATCH)?))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

async fn mark_published<O: Outbox>(
    state: &Home,
    deployment: ConvexDeployment,
    sequence: i64,
) -> Result<(), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        O::mark_published(conn, deployment, sequence)
            .map(|_| ())
            .map_err(|e| format!("{} outbox write failed: {e}", O::NAME))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

pub async fn publish_pending<O: Outbox>(
    state: &Home,
    deployment: ConvexDeployment,
    sink: &impl Sink<O::Signed>,
) -> Result<usize, String> {
    let (epoch, pending) = pending_changes::<O>(state, deployment).await?;
    let mut published = 0;
    for change in pending {
        let sequence = O::sequence(&change);
        match O::sign(state, epoch, change) {
            Some(signed) => {
                sink.publish(&signed).await?;
            }
            None => {
                warn!(
                    outbox = O::NAME,
                    sequence, "skipping a change that cannot be projected"
                );
            }
        }
        mark_published::<O>(state, deployment, sequence).await?;
        published += 1;
    }
    Ok(published)
}

pub async fn run_publisher<O: Outbox>(
    state: Home,
    deployment: ConvexDeployment,
    sink: impl Sink<O::Signed>,
) {
    let mut backoff = MIN_BACKOFF;
    loop {
        match publish_pending::<O>(&state, deployment, &sink).await {
            Ok(0) => {
                backoff = MIN_BACKOFF;
                tokio::time::sleep(IDLE_POLL).await;
            }
            Ok(published) => {
                backoff = MIN_BACKOFF;
                info!(
                    outbox = O::NAME,
                    ?deployment,
                    published,
                    "published outbox changes"
                );
            }
            Err(error) => {
                warn!(outbox = O::NAME, ?deployment, %error, "outbox publish failed; retrying");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        }
    }
}

pub async fn begin_canary_delivery(state: &Home) -> Result<(), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        conn.transaction(|conn| {
            begin_canary_delivery_on::<crate::pairing::routing::RoutingOutbox>(conn)?;
            begin_canary_delivery_on::<crate::pairing::invitations::InvitationOutbox>(conn)
        })
        .map_err(|e: diesel::result::Error| format!("canary outbox reset failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

fn begin_canary_delivery_on<O: Outbox>(conn: &mut PgConnection) -> QueryResult<()> {
    O::settle_canary(conn)?;
    O::backfill(conn)?;
    Ok(())
}
