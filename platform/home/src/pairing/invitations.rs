
use std::future::Future;

use diesel::prelude::*;
use uuid::Uuid;

use super::outbox::{self, ConvexDeployment, Outbox, PublishOutcome, Sink, with_published_at};
use crate::db::schema::{invitation_outbox as table, members};
use crate::relay_crypto::invitation::{
    InvitationProjection, InvitationState, SignedInvitationProjection, sign_invitation,
};
use crate::state::Home;

pub const INVITATION_EPOCH_SETTING: &str = "invitation_epoch";

pub trait InvitationSink: Send + Sync {
    fn publish(
        &self,
        signed: &SignedInvitationProjection,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send;
}

impl<T: InvitationSink> Sink<SignedInvitationProjection> for T {
    fn publish(
        &self,
        signed: &SignedInvitationProjection,
    ) -> impl Future<Output = Result<PublishOutcome, String>> + Send {
        InvitationSink::publish(self, signed)
    }
}

#[derive(Debug, Queryable)]
pub struct PendingRow {
    sequence: i64,
    invitation_id: Uuid,
    email: String,
    state: String,
}

pub struct InvitationOutbox;

impl Outbox for InvitationOutbox {
    type Pending = PendingRow;
    type Signed = SignedInvitationProjection;
    const NAME: &'static str = "invitation";
    const EPOCH_SETTING: &'static str = INVITATION_EPOCH_SETTING;

    fn backfill(conn: &mut PgConnection) -> QueryResult<usize> {
        let pending: Vec<(Uuid, String)> = members::table
            .filter(members::status.eq("pending"))
            .order(members::created_at.asc())
            .select((members::id, members::email))
            .load(conn)?;
        let rows: Vec<_> = pending
            .into_iter()
            .map(|(id, email)| {
                (
                    table::invitation_id.eq(id),
                    table::email.eq(email),
                    table::state.eq("pending"),
                )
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
    ) -> Result<Vec<PendingRow>, String> {
        let unpublished = table::table.into_boxed();
        let unpublished = with_published_at!(deployment, table, |published_at| {
            unpublished.filter(published_at.is_null())
        });
        unpublished
            .order(table::sequence.asc())
            .limit(limit)
            .select((
                table::sequence,
                table::invitation_id,
                table::email,
                table::state,
            ))
            .load::<PendingRow>(conn)
            .map_err(|e| format!("invitation outbox read failed: {e}"))
    }

    fn sequence(pending: &PendingRow) -> i64 {
        pending.sequence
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
        pending: PendingRow,
    ) -> Option<SignedInvitationProjection> {
        sign_invitation(
            InvitationProjection {
                controller_id: state.identity.controller_id.clone(),
                identity_epoch,
                invitation_id: pending.invitation_id.to_string(),
                email: pending.email.trim().to_lowercase(),
                state: InvitationState::parse(&pending.state)?,
                sequence: u64::try_from(pending.sequence).ok()?,
            },
            &state.identity.keypair.signing_key,
        )
        .ok()
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub async fn publish_pending(state: &Home, sink: &impl InvitationSink) -> Result<usize, String> {
    outbox::publish_pending::<InvitationOutbox>(state, ConvexDeployment::Production, sink).await
}
