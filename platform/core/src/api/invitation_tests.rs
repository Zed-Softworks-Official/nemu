//! NEM-135: the Invitation outbox, driven through Core's HTTP router
//! in-process. Inviting, revoking an Invitation and accepting it at pairing
//! each publish a signed Invitation projection to a fake Convex, which checks
//! every signature against the Controller's public key and keeps the latest
//! one per Invitation, as the real one does.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::collections::HashMap;
use std::sync::Mutex;

use axum::http::StatusCode;
use diesel::prelude::*;
use serde_json::json;

use super::local_access_tests::{CONTROLLER_ID, Home, identity_body, open_session, pair};
use crate::db::schema::settings;
use crate::pairing::invitations::{INVITATION_EPOCH_SETTING, InvitationSink, publish_pending};
use crate::pairing::routing::PublishOutcome;
use crate::relay::handler::IDENTITY_EPOCH_SETTING;
use crate::relay_crypto::invitation::{
    InvitationProjection, InvitationState, SignedInvitationProjection, verify_invitation,
};

/// Convex's side, faked: verifies, then keeps the latest per Invitation.
struct FakeConvex {
    controller_key: [u8; 32],
    latest: Mutex<HashMap<String, InvitationProjection>>,
}

impl FakeConvex {
    fn for_home(home: &Home) -> Self {
        Self {
            controller_key: home
                .state
                .identity
                .keypair
                .signing_key
                .verifying_key()
                .to_bytes(),
            latest: Mutex::default(),
        }
    }

    fn latest(&self, invitation_id: &str) -> Option<(String, InvitationState, u64)> {
        self.latest
            .lock()
            .unwrap()
            .get(invitation_id)
            .map(|p| (p.email.clone(), p.state, p.identity_epoch))
    }

    fn count(&self) -> usize {
        self.latest.lock().unwrap().len()
    }
}

impl InvitationSink for FakeConvex {
    async fn publish(&self, signed: &SignedInvitationProjection) -> Result<PublishOutcome, String> {
        let projection = verify_invitation(signed, CONTROLLER_ID, &self.controller_key)
            .map_err(|rejection| rejection.to_string())?;
        let mut latest = self.latest.lock().unwrap();
        let newer = latest.get(&projection.invitation_id).is_none_or(|current| {
            (projection.identity_epoch, projection.sequence)
                > (current.identity_epoch, current.sequence)
        });
        if !newer {
            return Ok(PublishOutcome::Stale);
        }
        latest.insert(projection.invitation_id.clone(), projection);
        Ok(PublishOutcome::Stored)
    }
}

/// A Home whose Invitation outbox starts empty, as if always published.
async fn invitation_home() -> Home {
    let home = Home::new().await;
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        diesel::sql_query("TRUNCATE invitation_outbox").execute(conn)?;
        diesel::delete(settings::table.find(IDENTITY_EPOCH_SETTING)).execute(conn)?;
        diesel::delete(settings::table.find(INVITATION_EPOCH_SETTING)).execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    home
}

async fn drain(home: &Home, convex: &FakeConvex) -> usize {
    let mut published = 0;
    loop {
        match publish_pending(&home.state, convex).await.unwrap() {
            0 => return published,
            n => published += n,
        }
    }
}

async fn owner(home: &Home) -> super::local_access_tests::Client {
    let code = home.pairing_code().await;
    pair(
        home,
        &code,
        71,
        identity_body("owner-1", "owner@example.com"),
    )
    .await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_invites_and_revokes_and_each_change_is_signed_and_published() {
    let _home = crate::db::HOME_TABLES.lock().await;
    let home = invitation_home().await;
    let convex = FakeConvex::for_home(&home);
    let owner = owner(&home).await;
    let session = open_session(&home, &owner).await.unwrap();
    // The first run covers epoch 1 with every pending Invitation: none yet.
    assert_eq!(drain(&home, &convex).await, 0);

    let (status, invited) = home
        .call(
            "POST",
            "/api/members",
            Some(&session),
            Some(json!({ "email": "  Guest@Example.com " })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let invitation_id = invited["id"].as_str().unwrap().to_string();
    assert_eq!(drain(&home, &convex).await, 1);
    assert_eq!(
        convex.latest(&invitation_id),
        Some(("guest@example.com".to_string(), InvitationState::Pending, 1))
    );

    // Inviting the same address again changes nothing.
    home.call(
        "POST",
        "/api/members",
        Some(&session),
        Some(json!({ "email": "guest@example.com" })),
    )
    .await;
    assert_eq!(drain(&home, &convex).await, 0);

    let (status, _) = home
        .call(
            "DELETE",
            &format!("/api/members/{invitation_id}"),
            Some(&session),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(drain(&home, &convex).await, 1);
    assert_eq!(
        convex.latest(&invitation_id).map(|(_, state, _)| state),
        Some(InvitationState::Revoked)
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_cannot_invite() {
    let _home = crate::db::HOME_TABLES.lock().await;
    let home = invitation_home().await;
    let convex = FakeConvex::for_home(&home);
    owner(&home).await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let code = home.pairing_code().await;
    let member = pair(
        &home,
        &code,
        72,
        identity_body("member-1", "member@example.com"),
    )
    .await;
    let session = open_session(&home, &member).await.unwrap();

    let (status, body) = home
        .call(
            "POST",
            "/api/members",
            Some(&session),
            Some(json!({ "email": "guest@example.com" })),
        )
        .await;

    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"]["code"], "owner_required");
    assert_eq!(drain(&home, &convex).await, 0);
    assert_eq!(convex.count(), 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn accepting_an_invitation_at_pairing_publishes_it_as_accepted() {
    let _home = crate::db::HOME_TABLES.lock().await;
    let home = invitation_home().await;
    let convex = FakeConvex::for_home(&home);
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let invited = home
        .member(None, "guest@example.com", "member", "pending")
        .await;
    drain(&home, &convex).await;

    let code = home.pairing_code().await;
    pair(
        &home,
        &code,
        73,
        identity_body("guest-1", "guest@example.com"),
    )
    .await;

    assert_eq!(drain(&home, &convex).await, 1);
    assert_eq!(
        convex.latest(&invited.to_string()),
        Some((
            "guest@example.com".to_string(),
            InvitationState::Accepted,
            1
        ))
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn existing_invitations_are_backfilled_and_republished_when_the_epoch_changes() {
    let _home = crate::db::HOME_TABLES.lock().await;
    let home = invitation_home().await;
    let convex = FakeConvex::for_home(&home);
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let invited = home
        .member(None, "guest@example.com", "member", "pending")
        .await;
    // Invitations from before the outbox: nothing of theirs is queued.
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| diesel::sql_query("TRUNCATE invitation_outbox").execute(conn))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(drain(&home, &convex).await, 1);
    assert_eq!(
        convex
            .latest(&invited.to_string())
            .map(|(_, state, epoch)| (state, epoch)),
        Some((InvitationState::Pending, 1))
    );
    assert_eq!(drain(&home, &convex).await, 0, "once per epoch");

    crate::identity::write_setting(&home.state.db, IDENTITY_EPOCH_SETTING, "2")
        .await
        .unwrap();
    assert_eq!(drain(&home, &convex).await, 1);
    assert_eq!(
        convex
            .latest(&invited.to_string())
            .map(|(_, state, epoch)| (state, epoch)),
        Some((InvitationState::Pending, 2))
    );
}
