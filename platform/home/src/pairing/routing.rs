//! The Membership routing outbox (ADR-0005, NEM-133).
//!
//! Membership authority stays on the Controller; Convex holds only a routing
//! projection, which it uses to decide which Accounts, and which of their
//! Access Clients, may post Relay envelopes for this Home. Every change to
//! whether an Account holds an active Membership lands in
//! `membership_routing_outbox` from a trigger on `members`, and every Access
//! Client paired or revoked under an active Membership from a trigger on
//! `access_clients`, in the same transaction as the change. That covers
//! pairing, accepting an Invitation, revoking an Access Client, removing a
//! Member, Leaving a Home and anything else that writes those tables. An
//! active projection names the Membership's Access Clients as they are when
//! it is signed, so a later row never names fewer than are current.
//!
//! [`crate::pairing::outbox`] signs each row with the Controller's Ed25519
//! identity key ([`crate::relay_crypto::projection`]) and publishes it,
//! retrying until Convex acknowledges it. When the identity epoch changes (a
//! restored Home), or the first time a Controller runs this code (alpha
//! Memberships that predate the outbox), it first enqueues an `active` row
//! for every active Membership, so Convex and the Access Clients learn the
//! new epoch.
//!
//! A projection names the Membership's role as it is when signed, so Convex
//! can tell the Home's Owners (ADR-0050). A role change under an active
//! Membership republishes it, from a trigger on `members`.

use std::future::Future;

use diesel::prelude::*;
use uuid::Uuid;

pub use super::outbox::PublishOutcome;
use super::outbox::{self, ConvexDeployment, Outbox, Sink, with_published_at};
use crate::db::schema::{access_clients, members, membership_routing_outbox as table};
use crate::relay_crypto::projection::{
    MAX_ROUTED_ACCESS_CLIENTS, MembershipProjection, MembershipRoutingRole, MembershipRoutingState,
    SignedMembershipProjection, sign_projection,
};
use crate::state::Home;

/// The identity epoch whose full set of active Memberships is already in
/// the outbox.
pub const ROUTING_EPOCH_SETTING: &str = "membership_routing_epoch";

/// Where signed Membership routing projections go: Convex, or a fake in
/// tests.
pub trait ProjectionSink: Send + Sync {
    fn publish(
        &self,
        signed: &SignedMembershipProjection,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send;
}

impl<T: ProjectionSink> Sink<SignedMembershipProjection> for T {
    fn publish(
        &self,
        signed: &SignedMembershipProjection,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send {
        ProjectionSink::publish(self, signed)
    }
}

#[derive(Debug, Queryable)]
struct PendingRow {
    sequence: i64,
    membership_id: Uuid,
    account_id: String,
    state: String,
}

pub struct PendingChange {
    row: PendingRow,
    /// The Membership's Access Clients now, newest first up to
    /// [`MAX_ROUTED_ACCESS_CLIENTS`], sorted by ID. Empty when ended.
    access_client_ids: Vec<String>,
    /// The Membership's role now. A Membership already deleted was ended,
    /// and an ended one names `member`, since it grants nothing.
    role: MembershipRoutingRole,
}

fn routed_role_on(
    conn: &mut PgConnection,
    membership_id: Uuid,
    state: &str,
) -> Result<MembershipRoutingRole, String> {
    if state != "active" {
        return Ok(MembershipRoutingRole::Member);
    }
    let role: Option<String> = members::table
        .find(membership_id)
        .select(members::role)
        .first(conn)
        .optional()
        .map_err(|e| format!("routing role read failed: {e}"))?;
    Ok(match role.as_deref() {
        Some("owner") => MembershipRoutingRole::Owner,
        _ => MembershipRoutingRole::Member,
    })
}

fn routed_access_clients_on(
    conn: &mut PgConnection,
    membership_id: Uuid,
) -> Result<Vec<String>, String> {
    let ids: Vec<Uuid> = access_clients::table
        .filter(access_clients::member_id.eq(membership_id))
        .order(access_clients::created_at.desc())
        .limit(i64::try_from(MAX_ROUTED_ACCESS_CLIENTS).unwrap_or(i64::MAX))
        .select(access_clients::id)
        .load(conn)
        .map_err(|e| format!("routing Access Client read failed: {e}"))?;
    let mut ids: Vec<String> = ids.into_iter().map(|id| id.to_string()).collect();
    ids.sort();
    Ok(ids)
}

fn routing_state(state: &str) -> Option<MembershipRoutingState> {
    match state {
        "active" => Some(MembershipRoutingState::Active),
        "ended" => Some(MembershipRoutingState::Ended),
        _ => None,
    }
}

/// The Membership routing outbox.
pub struct RoutingOutbox;

impl Outbox for RoutingOutbox {
    type Pending = PendingChange;
    type Signed = SignedMembershipProjection;
    const NAME: &'static str = "membership_routing";
    const EPOCH_SETTING: &'static str = ROUTING_EPOCH_SETTING;

    fn backfill(conn: &mut PgConnection) -> QueryResult<usize> {
        let active: Vec<(Uuid, Option<String>)> = members::table
            .filter(members::status.eq("active"))
            .filter(members::user_id.is_not_null())
            .order(members::created_at.asc())
            .select((members::id, members::user_id))
            .load(conn)?;
        let rows: Vec<_> = active
            .into_iter()
            .filter_map(|(id, account)| {
                account.map(|account| {
                    (
                        table::membership_id.eq(id),
                        table::account_id.eq(account),
                        table::state.eq("active"),
                    )
                })
            })
            .collect();
        diesel::insert_into(table::table)
            .values(&rows)
            .execute(conn)
    }

    fn pending(
        conn: &mut PgConnection,
        deployment: ConvexDeployment,
        limit: i64,
    ) -> Result<Vec<PendingChange>, String> {
        let unpublished = table::table.into_boxed();
        let unpublished = with_published_at!(deployment, table, |published_at| {
            unpublished.filter(published_at.is_null())
        });
        let rows = unpublished
            .order(table::sequence.asc())
            .limit(limit)
            .select((
                table::sequence,
                table::membership_id,
                table::account_id,
                table::state,
            ))
            .load::<PendingRow>(conn)
            .map_err(|e| format!("routing outbox read failed: {e}"))?;
        rows.into_iter()
            .map(|row| {
                let access_client_ids = if row.state == "active" {
                    routed_access_clients_on(conn, row.membership_id)?
                } else {
                    Vec::new()
                };
                let role = routed_role_on(conn, row.membership_id, &row.state)?;
                Ok(PendingChange {
                    row,
                    access_client_ids,
                    role,
                })
            })
            .collect()
    }

    fn sequence(pending: &PendingChange) -> i64 {
        pending.row.sequence
    }

    fn mark_published(
        conn: &mut PgConnection,
        deployment: ConvexDeployment,
        sequence: i64,
    ) -> QueryResult<usize> {
        let row = diesel::update(table::table.find(sequence));
        with_published_at!(deployment, table, |published_at| {
            row.set(published_at.eq(diesel::dsl::now)).execute(conn)
        })
    }

    fn settle_canary(conn: &mut PgConnection) -> QueryResult<usize> {
        diesel::update(table::table.filter(table::canary_published_at.is_null()))
            .set(table::canary_published_at.eq(diesel::dsl::now))
            .execute(conn)
    }

    fn sign(
        state: &Home,
        identity_epoch: u64,
        pending: PendingChange,
    ) -> Option<SignedMembershipProjection> {
        let PendingChange {
            row,
            access_client_ids,
            role,
        } = pending;
        sign_projection(
            MembershipProjection {
                controller_id: state.identity.controller_id.clone(),
                identity_epoch,
                membership_id: row.membership_id.to_string(),
                account_id: row.account_id,
                state: routing_state(&row.state)?,
                role,
                sequence: u64::try_from(row.sequence).ok()?,
                access_client_ids,
            },
            &state.identity.keypair.signing_key,
        )
        .ok()
    }
}

/// Signs and publishes up to one batch of pending routing changes.
/// The tests' entry point; Core publishes through [`outbox::spawn_publisher`].
#[cfg_attr(not(test), allow(dead_code))]
pub async fn publish_pending(state: &Home, sink: &impl ProjectionSink) -> Result<usize, String> {
    outbox::publish_pending::<RoutingOutbox>(state, ConvexDeployment::Production, sink).await
}
