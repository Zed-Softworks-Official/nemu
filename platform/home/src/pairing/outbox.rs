//! Publishing a signed-projection outbox to Convex (ADR-0005). The Convex
//! [`Sink`] is `nemu-relay`'s `HttpSink`; this crate knows no transport.
//!
//! The Membership routing outbox ([`crate::pairing::routing`], NEM-133) and
//! the Invitation outbox ([`crate::pairing::invitations`], NEM-135) work the
//! same way. A trigger writes a row for every change, in the change's own
//! transaction. [`publish_pending`] signs each row with the Controller's
//! Ed25519 identity key under the current identity epoch and hands it to a
//! [`Sink`] in sequence order, marking it published only once the sink
//! acknowledges it. A failure stops the batch, and [`spawn_publisher`]
//! retries with backoff. When the identity epoch changes (a restored Home),
//! or the first time a Controller runs an outbox, every current row is
//! enqueued again first, so Convex learns them under the current epoch.
//! Each outbox says only what is particular to it, through [`Outbox`].
//!
//! A Home on Canary also publishes to the Canary Convex (ADR-0045). Each
//! [`ConvexDeployment`] acknowledges rows on its own, so an unreachable
//! Canary Convex never holds up production.

use std::future::Future;
use std::time::Duration;

use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::identity::{IDENTITY_EPOCH_SETTING, INITIAL_IDENTITY_EPOCH, get_string, set_string};
use crate::state::Home;

const PUBLISH_BATCH: i64 = 32;
const IDLE_POLL: Duration = Duration::from_secs(3);
const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// How the sink took a projection. Both count as acknowledged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublishOutcome {
    /// It is now the latest projection for its subject.
    Stored,
    /// The sink already holds a newer one, so this change is superseded.
    Stale,
}

/// A Convex deployment Core registers with (ADR-0045). Production is the
/// main registration; the Canary Convex is kept only while the Home is on
/// Canary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConvexDeployment {
    Production,
    Canary,
}

/// Runs `$body` with `$column` bound to the outbox `$table`'s column that
/// records when a row reached `$deployment`: `published_at` for production,
/// `canary_published_at` for the Canary Convex. The two columns are
/// different Diesel types, so this picks one per call site.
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

/// Where an outbox's signed projections go: Convex, or a fake in tests.
pub trait Sink<Signed>: Send + Sync {
    fn publish(
        &self,
        signed: &Signed,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send;
}

/// What is particular to one outbox.
pub trait Outbox: Send + Sync + 'static {
    /// One unpublished row, with whatever signing it needs.
    type Pending: Send + 'static;
    type Signed: Serialize + Send + Sync;
    /// For logs.
    const NAME: &'static str;
    /// The identity epoch whose current rows are already in the outbox.
    const EPOCH_SETTING: &'static str;

    /// Enqueues a row for everything current, for a new identity epoch.
    fn backfill(conn: &mut PgConnection) -> QueryResult<usize>;
    /// Up to `limit` rows `deployment` has not acknowledged, oldest first.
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
    /// Marks every row the Canary Convex has not acknowledged, before
    /// [`Self::backfill`] enqueues what is current for a new Canary
    /// registration.
    fn settle_canary(conn: &mut PgConnection) -> QueryResult<usize>;
    /// `None` for a row nothing can ever project; it is skipped.
    fn sign(state: &Home, identity_epoch: u64, pending: Self::Pending) -> Option<Self::Signed>;
}

fn identity_epoch_on(conn: &mut PgConnection) -> Result<u64, String> {
    Ok(get_string(conn, IDENTITY_EPOCH_SETTING)?
        .and_then(|value| value.parse().ok())
        .unwrap_or(INITIAL_IDENTITY_EPOCH))
}

/// Enqueues every current row when the outbox has not covered the current
/// identity epoch yet. Returns the epoch and how many rows it added.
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

/// Signs and publishes up to one batch of the changes `deployment` has not
/// acknowledged, oldest first. Returns how many the sink acknowledged; stops
/// at the first failure, which leaves that change and every later one
/// pending.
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
                // Nothing can ever publish it, so it must not block the rest.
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

/// Drains the outbox to `deployment` until the task is aborted:
/// immediately while there is work, every few seconds when idle, and with
/// exponential backoff while publishing fails.
pub fn spawn_publisher<O: Outbox>(
    state: Home,
    deployment: ConvexDeployment,
    sink: impl Sink<O::Signed> + 'static,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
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
    })
}

/// Starts the Canary Convex's delivery over: every row so far counts as
/// delivered, and every current Membership and Invitation is enqueued, so a
/// new Canary registration learns the Home as it is now. Both outboxes
/// change in one transaction.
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
