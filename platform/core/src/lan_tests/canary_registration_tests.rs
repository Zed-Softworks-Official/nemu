//! NEM-372: a Home on Canary keeps a second registration with the Canary
//! Convex alongside production Convex (ADR-0045). Core runs its cloud link
//! against two fake Convex deployments, as `main` wires it: the production
//! Relay loop, and the Canary registration reconciled with the Canary Convex
//! the Updater reports. Local link offers arrive over each Convex's live
//! subscription (NEM-383), which the fakes serve when a test asks.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use diesel::prelude::*;
use serde_json::json;

use super::fake_convex::{FakeConvex, eventually, hanging, loopback};
use super::fixture::{CONTROLLER_ID, Client, Home, identity_body, open, pair};
use nemu_db::schema::settings;
use nemu_relay::link::{LinkOffer, LinkOffers};
use nemu_relay::{
    CANARY_CONVEX_SITE_URL_SETTING, CanaryRegistration, RelayState, spawn_relay_loop,
};

/// The two deployments a Canary Home registers with.
pub(super) struct Clouds {
    pub(super) production: FakeConvex,
    pub(super) canary: FakeConvex,
}

/// A Home with an Owner, whose outboxes start empty and which remembers no
/// Canary registration.
pub(super) async fn owned_home() -> (Home, Client) {
    let home = unclaimed_home().await;
    let owner = pair(&home, 81, identity_body("owner-1", "owner@example.com")).await;
    (home, owner)
}

/// A registered Home with no Members, whose outboxes start empty and which
/// remembers no Canary registration.
async fn unclaimed_home() -> Home {
    let home = Home::new().await;
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        diesel::sql_query("TRUNCATE membership_routing_outbox, invitation_outbox").execute(conn)?;
        diesel::delete(settings::table.find(CANARY_CONVEX_SITE_URL_SETTING)).execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    home
}

/// Whether `home` still remembers a Canary registration.
async fn remembers_canary(home: &Home) -> bool {
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        settings::table
            .find(CANARY_CONVEX_SITE_URL_SETTING)
            .count()
            .get_result::<i64>(conn)
    })
    .await
    .unwrap()
    .unwrap()
        > 0
}

pub(super) async fn clouds(home: &Home) -> Clouds {
    Clouds {
        production: FakeConvex::start(home).await,
        canary: FakeConvex::start(home).await,
    }
}

/// Core as it starts: the production Relay loop, and the Canary
/// registration, which `reconcile` brings in line with the Updater.
pub(super) fn start_core(home: &Home, clouds: &Clouds) -> Arc<CanaryRegistration> {
    let relay = RelayState::new(home.state.clone(), Some(clouds.production.link(home)));
    spawn_relay_loop(relay.clone(), None);
    canary_registration(home, relay)
}

pub(super) fn canary_registration(home: &Home, relay: RelayState) -> Arc<CanaryRegistration> {
    let identity = home.state.identity.clone();
    CanaryRegistration::new(relay, None, move |site_url| {
        Ok(nemu_relay::ConvexLink::loopback(
            site_url,
            identity.clone(),
            None,
        ))
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_reported_canary_convex_gets_a_registration_and_every_projection_change() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    eventually("both registrations", || {
        clouds.production.registered() && clouds.canary.registered()
    })
    .await;
    eventually("the Owner's Membership in both", || {
        clouds.production.holds_membership(&owner.membership_id)
            && clouds.canary.holds_membership(&owner.membership_id)
    })
    .await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await
        .to_string();
    let invitation = home
        .member(None, "guest@example.com", "member", "pending")
        .await
        .to_string();
    eventually("the new Membership and Invitation in both", || {
        [&clouds.production, &clouds.canary]
            .iter()
            .all(|convex| convex.holds_membership(&member) && convex.holds_invitation(&invitation))
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn joining_the_canary_convex_registers_and_publishes_before_it_returns() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let invitation = home
        .member(None, "guest@example.com", "member", "pending")
        .await
        .to_string();
    let clouds = clouds(&home).await;
    let canary = start_core(&home, &clouds);

    canary.join(&clouds.canary.site_url()).await.unwrap();

    assert!(clouds.canary.registered());
    assert!(clouds.canary.holds_membership(&owner.membership_id));
    assert!(clouds.canary.holds_invitation(&invitation));
}

/// Core's answer to `owner`'s request, read from `convex`'s mailbox once it
/// appears there.
async fn answered_through(
    convex: &FakeConvex,
    owner: &Client,
    sealed: &nemu_home::relay_crypto::envelope::SealedRequest,
    keys: &nemu_home::relay_crypto::envelope::RequestKeys,
) -> serde_json::Value {
    eventually("a reply", || !convex.replies().is_empty()).await;
    open(owner, sealed, keys, &convex.replies()[0])
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_relay_request_through_the_canary_convex_is_answered_through_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;
    clouds.canary.mail(&sealed);

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    let reply = answered_through(&clouds.canary, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    assert!(clouds.production.replies().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_relay_request_through_production_is_answered_through_production() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;
    clouds.production.mail(&sealed);

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    let reply = answered_through(&clouds.production, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    eventually("the Canary registration", || clouds.canary.registered()).await;
    assert!(clouds.canary.replies().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn with_no_canary_convex_reported_core_keeps_a_single_registration() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;
    clouds.production.mail(&sealed);

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(None)).await;

    let reply = answered_through(&clouds.production, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    eventually("the Owner's Membership", || {
        clouds.production.holds_membership(&owner.membership_id)
    })
    .await;
    assert_eq!(clouds.canary.all_calls(), 0);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_stable_home_that_remembers_a_canary_registration_deregisters_until_it_succeeds() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let before = start_core(&home, &clouds);
    before.join(&clouds.canary.site_url()).await.unwrap();
    drop(before);
    clouds.canary.fail_deregistering(2);

    // Core restarts on Stable, where the Updater reports no Canary Convex.
    let after = start_core(&home, &clouds);
    after.reconcile(Ok(None)).await;

    eventually("the third deregistration to succeed", || {
        !clouds.canary.registered()
    })
    .await;
    assert_eq!(clouds.canary.calls("/controllers/deregister"), 3);
    // Core forgets the URL only after the fake has answered, so wait for that
    // before stopping it, or the next start deregisters again.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    while remembers_canary(&home).await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting: the Canary registration forgotten"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    drop(after);

    // It is forgotten: the next start has nothing to deregister.
    let calls = clouds.canary.all_calls();
    let again = start_core(&home, &clouds);
    again.reconcile(Ok(None)).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(clouds.canary.all_calls(), calls);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn back_on_canary_before_a_deregister_finishes_publishes_everything_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let canary = start_core(&home, &clouds);
    canary.join(&clouds.canary.site_url()).await.unwrap();
    clouds.canary.lose_deregister_answers(usize::MAX);

    canary.reconcile(Ok(None)).await;
    eventually("the Canary Convex to delete the registration", || {
        !clouds.canary.registered()
    })
    .await;
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    eventually("the Owner's Membership in the Canary Convex again", || {
        clouds.canary.registered() && clouds.canary.holds_membership(&owner.membership_id)
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unreachable_canary_convex_leaves_production_working() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;
    clouds.production.mail(&sealed);
    let unreachable = hanging().await;

    let canary = start_core(&home, &clouds);
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        canary.reconcile(Ok(Some(unreachable))),
    )
    .await
    .expect("startup never waits on the Canary Convex");

    let reply = answered_through(&clouds.production, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    eventually("the Owner's Membership in production", || {
        clouds.production.registered() && clouds.production.holds_membership(&owner.membership_id)
    })
    .await;
    // Nothing listens on port 1.
    let refusing = loopback("http://127.0.0.1:1", &home).site_url;
    assert!(canary.join(&refusing).await.is_err());
}

/// Answers every Local link offer, as Core's WebRTC endpoint would.
struct AnswerEveryOffer;

impl LinkOffers for AnswerEveryOffer {
    fn answer<'a>(
        &'a self,
        _offer: &'a LinkOffer,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async { Some("controller-answer".to_string()) })
    }
}

/// Core as it starts, answering Local link offers on both deployments' live
/// subscriptions, with both subscriptions connected.
async fn start_core_answering_offers(home: &Home, clouds: &Clouds) -> Arc<CanaryRegistration> {
    let offers: Arc<dyn LinkOffers> = Arc::new(AnswerEveryOffer);
    let relay = RelayState::new(home.state.clone(), Some(clouds.production.live_link(home)));
    spawn_relay_loop(relay.clone(), Some(offers.clone()));
    let (identity, canary_convex) = (home.state.identity.clone(), clouds.canary.clone());
    let canary = CanaryRegistration::new(relay, Some(offers), move |site_url| {
        Ok(
            nemu_relay::ConvexLink::loopback(site_url, identity.clone(), None)
                .with_live(Arc::new(canary_convex.clone())),
        )
    });
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;
    eventually("both subscriptions", || {
        clouds.production.live_connections() > 0 && clouds.canary.live_connections() > 0
    })
    .await;
    canary
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_local_link_offer_through_the_canary_convex_is_answered_through_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let _canary = start_core_answering_offers(&home, &clouds).await;

    clouds.canary.offer("setup-canary");

    eventually("the answer in the Canary Convex", || {
        clouds.canary.answered_offers() == ["setup-canary"]
    })
    .await;
    assert!(clouds.production.answered_offers().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_local_link_offer_through_production_is_answered_through_production() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let _canary = start_core_answering_offers(&home, &clouds).await;

    clouds.production.offer("setup-production");

    eventually("the answer in production", || {
        clouds.production.answered_offers() == ["setup-production"]
    })
    .await;
    assert!(clouds.canary.answered_offers().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_relay_request_on_the_canary_subscription_is_answered_through_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let _canary = start_core_answering_offers(&home, &clouds).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;

    clouds.canary.mail_live(&sealed);

    let reply = answered_through(&clouds.canary, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    assert!(clouds.production.replies().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_relay_request_on_the_production_subscription_is_answered_through_production() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, owner) = owned_home().await;
    let clouds = clouds(&home).await;
    let _canary = start_core_answering_offers(&home, &clouds).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;

    clouds.production.mail_live(&sealed);

    let reply = answered_through(&clouds.production, &owner, &sealed, &keys).await;
    assert_eq!(reply["type"], "systemStatus", "{reply}");
    assert!(clouds.canary.replies().is_empty());
}

/// Opens `home`'s Claim window, as its first boot does, and returns the
/// report that tells Convex so.
async fn open_claim_window(home: &Home) -> serde_json::Value {
    let closes_at =
        nemu_home::pairing::claim::open_on_boot(&home.state.db, CONTROLLER_ID, chrono::Utc::now())
            .await
            .unwrap()
            .expect("an unclaimed Home's first boot opens the window");
    json!({ "open": true, "closesAt": closes_at.timestamp_millis() })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_canary_home_reports_its_claim_window_to_both_deployments() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = unclaimed_home().await;
    let opened = open_claim_window(&home).await;
    let clouds = clouds(&home).await;

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    eventually("the open window in both", || {
        [&clouds.production, &clouds.canary]
            .iter()
            .all(|convex| convex.claim_windows() == [opened.clone()])
    })
    .await;
    pair(&home, 82, identity_body("owner-1", "owner@example.com")).await;
    let closed = json!({ "open": false });
    eventually("the claimed window closed in both", || {
        [&clouds.production, &clouds.canary]
            .iter()
            .all(|convex| convex.claim_windows() == [opened.clone(), closed.clone()])
    })
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_stable_home_reports_its_claim_window_only_to_production() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = unclaimed_home().await;
    let opened = open_claim_window(&home).await;
    let clouds = clouds(&home).await;

    let canary = start_core(&home, &clouds);
    canary.reconcile(Ok(None)).await;

    eventually("the open window in production", || {
        clouds.production.claim_windows() == [opened.clone()]
    })
    .await;
    pair(&home, 82, identity_body("owner-1", "owner@example.com")).await;
    eventually("the claimed window closed in production", || {
        clouds.production.claim_windows() == [opened.clone(), json!({ "open": false })]
    })
    .await;
    assert_eq!(clouds.canary.all_calls(), 0);
}

/// NEM-497: a Canary Convex that refuses this Controller as retired is
/// kept in the Home, as the production one is, so a restarted Core stays
/// quiet on Canary too.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_canary_convex_that_retired_this_controller_is_kept_in_the_home() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _owner) = owned_home().await;
    let clouds = clouds(&home).await;
    clouds.canary.retire();
    let relay = RelayState::new(home.state.clone(), None);
    let canary = canary_registration(&home, relay);

    canary.reconcile(Ok(Some(clouds.canary.site_url()))).await;

    let kept = || async {
        nemu_home::identity::read_setting(
            &home.state.db,
            nemu_relay::registration::RETIRED_INSTANCE_SETTING,
        )
        .await
        .unwrap()
    };
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while kept().await.is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "retirement not kept"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(kept().await.unwrap().starts_with(CONTROLLER_ID));
}
