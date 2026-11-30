//! Publishing a signed-projection outbox to Convex (ADR-0005).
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

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tracing::{info, warn};

use crate::identity::{get_string, set_string};
use crate::registration::ControllerSessions;
use crate::relay::handler::{IDENTITY_EPOCH_SETTING, INITIAL_IDENTITY_EPOCH};
use crate::state::AppState;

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
    /// Up to `limit` unpublished rows, oldest first.
    fn pending(conn: &mut PgConnection, limit: i64) -> Result<Vec<Self::Pending>, String>;
    fn sequence(pending: &Self::Pending) -> i64;
    fn mark_published(conn: &mut PgConnection, sequence: i64) -> QueryResult<usize>;
    /// `None` for a row nothing can ever project; it is skipped.
    fn sign(state: &AppState, identity_epoch: u64, pending: Self::Pending) -> Option<Self::Signed>;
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

async fn pending_changes<O: Outbox>(state: &AppState) -> Result<(u64, Vec<O::Pending>), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        let (epoch, added) = reconcile_epoch_on::<O>(conn)?;
        if added > 0 {
            info!(
                outbox = O::NAME,
                identity_epoch = epoch,
                rows = added,
                "enqueued every current row for the identity epoch"
            );
        }
        Ok((epoch, O::pending(conn, PUBLISH_BATCH)?))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

async fn mark_published<O: Outbox>(state: &AppState, sequence: i64) -> Result<(), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        O::mark_published(conn, sequence)
            .map(|_| ())
            .map_err(|e| format!("{} outbox write failed: {e}", O::NAME))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

/// Signs and publishes up to one batch of pending changes, oldest first.
/// Returns how many the sink acknowledged; stops at the first failure, which
/// leaves that change and every later one pending.
pub async fn publish_pending<O: Outbox>(
    state: &AppState,
    sink: &impl Sink<O::Signed>,
) -> Result<usize, String> {
    let (epoch, pending) = pending_changes::<O>(state).await?;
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
        mark_published::<O>(state, sequence).await?;
        published += 1;
    }
    Ok(published)
}

/// Drains the outbox for as long as Core runs: immediately while there is
/// work, every few seconds when idle, and with exponential backoff while
/// publishing fails.
pub fn spawn_publisher<O: Outbox>(state: AppState, sink: impl Sink<O::Signed> + 'static) {
    tokio::spawn(async move {
        let mut backoff = MIN_BACKOFF;
        loop {
            match publish_pending::<O>(&state, &sink).await {
                Ok(0) => {
                    backoff = MIN_BACKOFF;
                    tokio::time::sleep(IDLE_POLL).await;
                }
                Ok(published) => {
                    backoff = MIN_BACKOFF;
                    info!(outbox = O::NAME, published, "published outbox changes");
                }
                Err(error) => {
                    warn!(outbox = O::NAME, %error, "outbox publish failed; retrying");
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
        }
    });
}

/// Publishes to a Convex endpoint over HTTP with the Controller session, as
/// `{ signed }`. Convex checks the signature against the Controller public
/// key it registered.
pub struct HttpSink {
    client: reqwest::Client,
    url: String,
    convex: Arc<ControllerSessions>,
}

impl HttpSink {
    pub fn new(site_url: &str, path: &str, convex: Arc<ControllerSessions>) -> Self {
        Self {
            client: reqwest::Client::new(),
            url: format!("{}{path}", site_url.trim_end_matches('/')),
            convex,
        }
    }
}

#[derive(Deserialize)]
struct PublishReply {
    outcome: PublishOutcome,
}

impl<Signed: Serialize + Sync> Sink<Signed> for HttpSink {
    async fn publish(&self, signed: &Signed) -> Result<PublishOutcome, String> {
        let response = self
            .convex
            .post(&self.client, &self.url, &json!({ "signed": signed }))
            .await
            .map_err(|e| format!("publish {e}"))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("publish failed ({status})"));
        }
        response
            .json::<PublishReply>()
            .await
            .map(|reply| reply.outcome)
            .map_err(|_| "publish reply unreadable".to_string())
    }
}
