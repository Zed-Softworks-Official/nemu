//! Channel handoff (ADR-0046, NEM-371): a paired Access Client approves a
//! new Access Client for its own Membership on the other channel's
//! dashboard, on a Local link or over the Relay. The new Access Client sends
//! nothing to the Controller itself: its public keys and Account proof reach
//! the approver by a top-level navigation, and its Access grant comes back
//! the same way.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use ed25519_dalek::SigningKey;
use serde_json::{Value, json};
use uuid::Uuid;

use super::canary_registration_tests::canary_registration;
use super::fake_convex::FakeConvex;
use super::fixture::{CONTROLLER_ID, Client, Home, code, new_keys};
use super::local_pairing_tests::token;
use nemu_home::pairing::access_clients::{AccessClientInput, insert_access_client};
use nemu_home::relay_crypto::controller_encryption_key::{
    EncryptionKeyRejection, verify_encryption_key,
};
use nemu_home::relay_crypto::cpace::PartyKeys;
use nemu_home::relay_crypto::grant::verify_grant;
use nemu_home::relay_crypto::wire::b64url_encode;
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
};

/// An Access Client already paired to `member`.
async fn paired(home: &Home, member: Uuid, seed: u8) -> Client {
    let (signing, keys) = new_keys(seed);
    let id = Uuid::new_v4();
    insert_access_client(
        &home.state.db,
        AccessClientInput {
            id,
            member_id: member,
            label: "Stable dashboard browser".into(),
            signing_key: keys.signing_key,
            encryption_key: keys.encryption_key,
        },
        None,
    )
    .await
    .unwrap();
    Client {
        signing,
        keys,
        access_client_id: id.to_string(),
        membership_id: member.to_string(),
        grant: String::new(),
        pinned: home.controller_keys(),
    }
}

/// A Home with an Owner and a Member, each with one Access Client.
struct Household {
    home: Home,
    owner: Uuid,
    member: Uuid,
    owner_client: Client,
    member_client: Client,
}

async fn household() -> Household {
    let home = Home::new().await;
    let owner = home
        .member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let owner_client = paired(&home, owner, 1).await;
    let member_client = paired(&home, member, 2).await;
    Household {
        home,
        owner,
        member,
        owner_client,
        member_client,
    }
}

/// The other dashboard's new Access Client: keys only it holds.
struct NewDashboard {
    signing: SigningKey,
    keys: PartyKeys,
}

fn new_dashboard(seed: u8) -> NewDashboard {
    let (signing, keys) = new_keys(seed);
    NewDashboard { signing, keys }
}

fn handoff(dashboard: &str, new: &NewDashboard, pairing_token: &str) -> Value {
    json!({
        "type": "approveChannelHandoff",
        "dashboard": dashboard,
        "pairingToken": pairing_token,
        "signingKey": b64url_encode(&new.keys.signing_key),
        "encryptionKey": b64url_encode(&new.keys.encryption_key),
    })
}

/// The Controller encryption key in the reply, checked as the new dashboard
/// checks it: signed by the Controller's identity key.
fn signed_encryption_key(
    reply: &Value,
    signing_key: &[u8; 32],
) -> Result<[u8; 32], EncryptionKeyRejection> {
    verify_encryption_key(
        CONTROLLER_ID,
        signing_key,
        reply["controllerEncryptionKey"]
            .as_str()
            .unwrap_or_default(),
        reply["controllerEncryptionKeySignature"]
            .as_str()
            .unwrap_or_default(),
    )
}

/// The new Access Client, from the approver's reply, checked as the new
/// dashboard checks it.
fn collect(home: &Home, reply: &Value, new: &NewDashboard, membership: Uuid) -> Client {
    assert_eq!(reply["type"], "channelHandoff", "{reply}");
    assert_eq!(reply["controllerId"], CONTROLLER_ID);
    assert_eq!(reply["membershipId"], membership.to_string());
    let pinned = home.controller_keys();
    assert_eq!(
        signed_encryption_key(reply, &pinned.signing_key),
        Ok(pinned.encryption_key)
    );
    let grant = verify_grant(
        reply["grant"].as_str().unwrap(),
        CONTROLLER_ID,
        &pinned.signing_key,
    )
    .unwrap();
    assert_eq!(grant.access_client_id, reply["accessClientId"]);
    assert_eq!(grant.membership_id, membership.to_string());
    assert_eq!(
        (grant.signing_key, grant.encryption_key),
        (new.keys.signing_key, new.keys.encryption_key)
    );
    Client {
        signing: new.signing.clone(),
        keys: new.keys,
        access_client_id: grant.access_client_id,
        membership_id: grant.membership_id,
        grant: reply["grant"].as_str().unwrap().to_string(),
        pinned,
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_hands_off_to_the_canary_dashboard_over_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let canary = new_dashboard(10);

    let reply = home
        .ask_over_relay(
            &household.member_client,
            handoff("canary", &canary, &token("member-1", "member@example.com")),
        )
        .await;
    let handed_off = collect(home, &reply, &canary, household.member);

    assert_eq!(
        home.ask_over_relay(&handed_off, json!({ "type": "getSession" }))
            .await,
        json!({ "type": "session", "role": "member", "features": ["automations"] })
    );

    let listed = home
        .ask(
            &household.owner_client,
            json!({ "type": "listAccessClients" }),
        )
        .await;
    let entry = listed["accessClients"]
        .as_array()
        .unwrap()
        .iter()
        .find(|client| client["id"] == handed_off.access_client_id)
        .expect("the handed-off Access Client is listed")
        .clone();
    assert_eq!(entry["label"], "Canary dashboard");

    let records = home.audit_records().await;
    let pair = records
        .iter()
        .find(|record| {
            record["detail"]["action"] == "pair"
                && record["detail"]["accessClientId"] == handed_off.access_client_id
        })
        .expect("a pairing record");
    assert_eq!(pair["kind"], "access_client_paired");
    assert_eq!(pair["actorUserId"], "member-1");
    assert_eq!(pair["detail"]["label"], "Canary dashboard");
    assert_eq!(
        pair["detail"]["method"]["channel_handoff"],
        json!({
            "dashboard": "canary",
            "approverAccessClientId": household.member_client.access_client_id,
        })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_new_dashboard_refuses_an_encryption_key_the_controller_did_not_sign() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let canary = new_dashboard(16);
    let pinned = home.controller_keys();

    let reply = home
        .ask_over_relay(
            &household.member_client,
            handoff("canary", &canary, &token("member-1", "member@example.com")),
        )
        .await;
    collect(home, &reply, &canary, household.member);

    // An approver that swaps in a key of its own.
    let mut tampered = reply.clone();
    tampered["controllerEncryptionKey"] = json!(b64url_encode(&canary.keys.encryption_key));
    assert_eq!(
        signed_encryption_key(&tampered, &pinned.signing_key),
        Err(EncryptionKeyRejection::BadSignature)
    );

    // The real key, checked against another identity key.
    assert_eq!(
        signed_encryption_key(&reply, &canary.keys.signing_key),
        Err(EncryptionKeyRejection::BadSignature)
    );
}

/// The refusal's code, after checking the reply is one.
fn refusal(reply: &Value) -> &str {
    assert_eq!(reply["type"], "commandResult", "{reply}");
    assert_eq!(reply["ok"], false, "{reply}");
    code(reply)
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_handoff_pairs_only_the_approvers_own_account_and_membership() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let canary = new_dashboard(11);

    // Another Account's proof: even a Member of this Home.
    let others = home
        .ask_over_relay(
            &household.member_client,
            handoff("canary", &canary, &token("owner-1", "owner@example.com")),
        )
        .await;
    assert_eq!(refusal(&others), "channel_handoff_other_account");

    // An Owner can't hand off for another Membership's Account.
    let for_member = home
        .ask_over_relay(
            &household.owner_client,
            handoff("canary", &canary, &token("member-1", "member@example.com")),
        )
        .await;
    assert_eq!(refusal(&for_member), "channel_handoff_other_account");

    // An Account outside the Home.
    let stranger = home
        .ask(
            &household.member_client,
            handoff(
                "canary",
                &canary,
                &token("stranger-1", "stranger@example.com"),
            ),
        )
        .await;
    assert_eq!(refusal(&stranger), "channel_handoff_other_account");

    // An Account proof that does not verify.
    let forged = home
        .ask(
            &household.member_client,
            handoff("canary", &canary, "not-a-token"),
        )
        .await;
    assert_eq!(refusal(&forged), "invalid_account_proof");

    // Nothing was bound: the same keys still hand off for their own Account.
    let reply = home
        .ask_over_relay(
            &household.owner_client,
            handoff("canary", &canary, &token("owner-1", "owner@example.com")),
        )
        .await;
    collect(home, &reply, &canary, household.owner);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_revoked_or_inactive_approver_cannot_hand_off() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let canary = new_dashboard(12);
    let member_token = token("member-1", "member@example.com");

    let revoked = paired(home, household.member, 3).await;
    let reply = home
        .ask_over_relay(&revoked, json!({ "type": "revokeCurrent" }))
        .await;
    assert_eq!(reply["ok"], true, "{reply}");
    let after_revoke = home
        .ask_over_relay(&revoked, handoff("canary", &canary, &member_token))
        .await;
    assert_eq!(refusal(&after_revoke), "tombstoned_access_client");

    let inactive = home
        .member(
            Some("pending-1"),
            "pending@example.com",
            "member",
            "pending",
        )
        .await;
    let inactive_client = paired(home, inactive, 4).await;
    let from_inactive = home
        .ask_over_relay(
            &inactive_client,
            handoff(
                "canary",
                &canary,
                &token("pending-1", "pending@example.com"),
            ),
        )
        .await;
    assert_eq!(refusal(&from_inactive), "inactive_membership");

    // Neither bound the keys.
    let reply = home
        .ask_over_relay(
            &household.member_client,
            handoff("canary", &canary, &member_token),
        )
        .await;
    collect(home, &reply, &canary, household.member);
}

/// An Updater that switches channel without installing anything. Its
/// Canary manifest names `canary_convex_site_url`.
struct SwitchingUpdater {
    canary_convex_site_url: String,
    channel: std::sync::Mutex<String>,
}

impl UpdaterControl for SwitchingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        let channel = self.channel.lock().unwrap().clone();
        Ok(ReleaseStatus {
            platform_version: "0.4.10".to_string(),
            canary_convex_site_url: (channel == "canary")
                .then(|| self.canary_convex_site_url.clone()),
            channel,
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
        })
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err("not under test".to_string())
    }

    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
        *self.channel.lock().unwrap() = channel.to_string();
        Ok(SwitchChannelOutcome {
            channel: channel.to_string(),
            installed: false,
        })
    }

    fn maintenance_mode(&self) -> bool {
        false
    }

    fn open_link(&self, _client: &str, _offer: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".to_string())
    }

    fn canary_convex_site_url(
        &self,
        _channel: nemu_home::updater_control::ReleaseChannel,
    ) -> Result<Option<String>, String> {
        Ok(Some(self.canary_convex_site_url.clone()))
    }
}

fn switch_to(channel: &str) -> Value {
    json!({ "type": "switchReleaseChannel", "channel": channel })
}

fn session_role(reply: &Value) -> &str {
    assert_eq!(reply["type"], "session", "{reply}");
    reply["role"].as_str().unwrap()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_handed_off_access_client_outlives_channel_switches_until_revoked() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let mut household = household().await;
    let canary_convex = FakeConvex::start(&household.home).await;
    household.home.state.updater = Arc::new(SwitchingUpdater {
        canary_convex_site_url: canary_convex.site_url(),
        channel: std::sync::Mutex::new("stable".to_string()),
    });
    household.home = household.home.rebuilt();
    let registration = canary_registration(&household.home, household.home.relay());
    household.home.state.canary_convex.keep(registration);
    let home = &household.home;
    let owner = &household.owner_client;

    let canary = new_dashboard(13);
    let reply = home
        .ask_over_relay(
            owner,
            handoff("canary", &canary, &token("owner-1", "owner@example.com")),
        )
        .await;
    let handed_off = collect(home, &reply, &canary, household.owner);

    for channel in ["stable", "canary", "stable"] {
        let switched = home.ask(owner, switch_to(channel)).await;
        assert_eq!(switched["type"], "switchReleaseChannel", "{switched}");
        let session = home
            .ask_over_relay(&handed_off, json!({ "type": "getSession" }))
            .await;
        assert_eq!(session_role(&session), "owner");
    }

    let revoked = home
        .ask(
            owner,
            json!({
                "type": "revokeAccessClient",
                "accessClientId": handed_off.access_client_id,
            }),
        )
        .await;
    assert_eq!(revoked["ok"], true, "{revoked}");
    let after = home
        .ask_over_relay(&handed_off, json!({ "type": "getSession" }))
        .await;
    assert_eq!(refusal(&after), "tombstoned_access_client");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_canary_dashboard_hands_off_back_to_the_stable_one_on_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let stable = new_dashboard(14);

    let reply = home
        .ask(
            &household.member_client,
            handoff("stable", &stable, &token("member-1", "member@example.com")),
        )
        .await;
    let handed_off = collect(home, &reply, &stable, household.member);
    assert_eq!(
        session_role(&home.ask(&handed_off, json!({ "type": "getSession" })).await),
        "member"
    );

    let records = home.audit_records().await;
    let pair = records
        .iter()
        .find(|record| record["detail"]["accessClientId"] == handed_off.access_client_id)
        .expect("a pairing record");
    assert_eq!(pair["detail"]["label"], "Stable dashboard");
    assert_eq!(
        pair["detail"]["method"]["channel_handoff"]["dashboard"],
        "stable"
    );

    // The same keys can't be handed off twice.
    let again = home
        .ask(
            &household.member_client,
            handoff("canary", &stable, &token("member-1", "member@example.com")),
        )
        .await;
    assert_eq!(refusal(&again), "access_client_keys_in_use");

    // Nor can a dashboard nobody runs.
    let unknown = home
        .ask(
            &household.member_client,
            handoff(
                "beta",
                &new_dashboard(15),
                &token("member-1", "member@example.com"),
            ),
        )
        .await;
    assert_eq!(refusal(&unknown), "protocol_mismatch");
}
