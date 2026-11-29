//! The Invitation outbox (ADR-0005, NEM-135).
//!
//! The Controller is the only Invitation authority. An Invitation is a
//! pending Member, made by `invite_member`, which already checks the Owner.
//! Every change to one lands in `invitation_outbox` from a trigger on
//! `members`, in the same transaction: inviting (`pending`), accepting it at
//! pairing (`accepted`) and deleting it first (`revoked`). Convex lists the
//! pending ones to the invitee by email; it cannot make or change one.
//!
//! [`publish_pending`] signs each row with the Controller's Ed25519 identity
//! key ([`crate::relay_crypto::invitation`]) under the current identity epoch
//! and hands it to an [`InvitationSink`], in sequence order, marking it
//! published only once the sink acknowledges it, as the Membership routing
//! outbox ([`crate::pairing::routing`]) does. When the identity epoch changes,
//! or the first time a Controller runs this code, it first enqueues every
//! pending Invitation again, so Convex learns them under the current epoch.

use std::future::Future;
use std::time::Duration;

use diesel::prelude::*;
use serde::Deserialize;
use serde_json::json;
use tracing::{info, warn};
use uuid::Uuid;

use crate::db::schema::{invitation_outbox as outbox, members};
use crate::identity::{get_string, set_string};
use crate::pairing::routing::PublishOutcome;
use crate::relay::handler::{IDENTITY_EPOCH_SETTING, INITIAL_IDENTITY_EPOCH};
use crate::relay_crypto::invitation::{
    InvitationProjection, InvitationState, SignedInvitationProjection, sign_invitation,
};
use crate::state::AppState;

/// The identity epoch whose pending Invitations are already in the outbox.
pub const INVITATION_EPOCH_SETTING: &str = "invitation_epoch";

const PUBLISH_BATCH: i64 = 32;
const IDLE_POLL: Duration = Duration::from_secs(3);
const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

/// Where signed Invitation projections go: Convex, or a fake in tests.
pub trait InvitationSink {
    fn publish(
        &self,
        signed: &SignedInvitationProjection,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send;
}

#[derive(Debug, Queryable)]
struct PendingRow {
    sequence: i64,
    invitation_id: Uuid,
    email: String,
    state: String,
}

fn identity_epoch_on(conn: &mut PgConnection) -> Result<u64, String> {
    Ok(get_string(conn, IDENTITY_EPOCH_SETTING)?
        .and_then(|value| value.parse().ok())
        .unwrap_or(INITIAL_IDENTITY_EPOCH))
}

/// Enqueues every pending Invitation when the outbox has not covered the
/// current identity epoch yet. Returns the epoch and how many rows it added.
fn reconcile_epoch_on(conn: &mut PgConnection) -> Result<(u64, usize), String> {
    conn.transaction(|conn| -> Result<(u64, usize), anyhow::Error> {
        let epoch = identity_epoch_on(conn).map_err(anyhow::Error::msg)?;
        let covered = get_string(conn, INVITATION_EPOCH_SETTING)
            .map_err(anyhow::Error::msg)?
            .and_then(|value| value.parse::<u64>().ok());
        if covered == Some(epoch) {
            return Ok((epoch, 0));
        }
        let pending: Vec<(Uuid, String)> = members::table
            .filter(members::status.eq("pending"))
            .order(members::created_at.asc())
            .select((members::id, members::email))
            .load(conn)?;
        let rows: Vec<_> = pending
            .into_iter()
            .map(|(id, email)| {
                (
                    outbox::invitation_id.eq(id),
                    outbox::email.eq(email),
                    outbox::state.eq("pending"),
                )
            })
            .collect();
        let added = diesel::insert_into(outbox::table)
            .values(&rows)
            .execute(conn)?;
        set_string(conn, INVITATION_EPOCH_SETTING, &epoch.to_string())
            .map_err(anyhow::Error::msg)?;
        Ok((epoch, added))
    })
    .map_err(|error| format!("invitation outbox reconcile failed: {error}"))
}

async fn pending_changes(state: &AppState) -> Result<(u64, Vec<PendingRow>), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        let (epoch, added) = reconcile_epoch_on(conn)?;
        if added > 0 {
            info!(
                identity_epoch = epoch,
                invitations = added,
                "enqueued Invitation projections for the identity epoch"
            );
        }
        let pending = outbox::table
            .filter(outbox::published_at.is_null())
            .order(outbox::sequence.asc())
            .limit(PUBLISH_BATCH)
            .select((
                outbox::sequence,
                outbox::invitation_id,
                outbox::email,
                outbox::state,
            ))
            .load::<PendingRow>(conn)
            .map_err(|e| format!("invitation outbox read failed: {e}"))?;
        Ok((epoch, pending))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

async fn mark_published(state: &AppState, sequence: i64) -> Result<(), String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(move |conn| {
        diesel::update(outbox::table.find(sequence))
            .set(outbox::published_at.eq(diesel::dsl::now))
            .execute(conn)
            .map(|_| ())
            .map_err(|e| format!("invitation outbox write failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

/// Signs and publishes up to one batch of pending changes, oldest first.
/// Returns how many the sink acknowledged; stops at the first failure, which
/// leaves that change and every later one pending.
pub async fn publish_pending(
    state: &AppState,
    sink: &impl InvitationSink,
) -> Result<usize, String> {
    let (epoch, pending) = pending_changes(state).await?;
    let mut published = 0;
    for change in pending {
        let signed = InvitationState::parse(&change.state)
            .ok_or(())
            .and_then(|invitation_state| {
                sign_invitation(
                    InvitationProjection {
                        controller_id: state.identity.controller_id.clone(),
                        identity_epoch: epoch,
                        invitation_id: change.invitation_id.to_string(),
                        email: change.email.trim().to_lowercase(),
                        state: invitation_state,
                        sequence: u64::try_from(change.sequence).unwrap_or(0),
                    },
                    &state.identity.keypair.signing_key,
                )
                .map_err(|_| ())
            });
        match signed {
            Ok(signed) => {
                sink.publish(&signed).await?;
            }
            Err(()) => {
                // Nothing can ever publish it, so it must not block the rest.
                warn!(
                    sequence = change.sequence,
                    "skipping an Invitation change that cannot be projected"
                );
            }
        }
        mark_published(state, change.sequence).await?;
        published += 1;
    }
    Ok(published)
}

/// Publishes to Convex over HTTP (`POST /invitations/publish`) with the
/// Controller session. Convex checks the signature against the Controller
/// public key it registered.
pub struct HttpSink {
    client: reqwest::Client,
    url: String,
    convex: std::sync::Arc<crate::registration::ControllerSessions>,
}

impl HttpSink {
    pub fn new(
        site_url: &str,
        convex: std::sync::Arc<crate::registration::ControllerSessions>,
    ) -> Self {
        Self {
            client: reqwest::Client::new(),
            url: format!("{}/invitations/publish", site_url.trim_end_matches('/')),
            convex,
        }
    }
}

#[derive(Deserialize)]
struct PublishReply {
    outcome: PublishOutcome,
}

impl InvitationSink for HttpSink {
    async fn publish(&self, signed: &SignedInvitationProjection) -> Result<PublishOutcome, String> {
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

/// Drains the outbox for as long as Core runs, as the routing publisher does.
pub fn spawn_publisher(state: AppState, sink: impl InvitationSink + Send + Sync + 'static) {
    tokio::spawn(async move {
        let mut backoff = MIN_BACKOFF;
        loop {
            match publish_pending(&state, &sink).await {
                Ok(0) => {
                    backoff = MIN_BACKOFF;
                    tokio::time::sleep(IDLE_POLL).await;
                }
                Ok(published) => {
                    backoff = MIN_BACKOFF;
                    info!(published, "published Invitation changes");
                }
                Err(error) => {
                    warn!(%error, "Invitation publish failed; retrying");
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
        }
    });
}
