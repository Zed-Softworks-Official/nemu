//! Seam 1 (NEM-318 spec, NEM-331): the LAN HTTP suites (claim window, Local
//! pairing, approvals, Recovery Key recovery, status, routing) ported to
//! Core's request handler on a Local link. Pairing runs as handshake
//! messages from a client with no Access grant yet; everything after it is
//! a sealed Controller request.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use chrono::{Duration, Utc};
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Client, Home, identity_body, new_keys, pair};
use super::local_pairing_tests::{
    Started, expired_token, seal, seal_keeping_reply_key, started_from, token,
};
use super::routing_tests::{FakeConvex, drain, routed_home, routing};
use super::system_status_tests::{household, request_on};
use nemu_home::pairing::claim::{self, ClaimStatus};
use nemu_home::pairing::exchange::MAX_RECOVERY_ATTEMPTS;
use nemu_home::relay_crypto::cpace::{CpaceError, Initiator, PairingContext, PartyKeys};
use nemu_home::relay_crypto::grant::verify_grant;
use nemu_home::relay_crypto::local_pairing;
use nemu_home::relay_crypto::projection::MembershipRoutingState;
use nemu_home::relay_crypto::recovery_key::{self, RecoveryKey};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_encode};
use nemu_relay::handler::{RequestPath, handle_handshake};

/// A path on a fresh Local link.
fn link(home: &Home) -> RequestPath {
    RequestPath::LocalLink(home.relay().open_links.open().0)
}

/// One handshake message on `path`, and Core's reply.
async fn handshake_on(home: &Home, path: RequestPath, message: Value) -> Value {
    handle_handshake(&home.relay(), path, message.to_string().as_bytes()).await
}

async fn handshake(home: &Home, message: Value) -> Value {
    handshake_on(home, link(home), message).await
}

fn code(reply: &Value) -> &str {
    reply["error"]["code"].as_str().unwrap_or("")
}

/// A signed run on a Local link with the Account's `token`: the paired
/// Access Client, or Core's whole reply when it did not pair at once.
async fn try_pair_signed(home: &Home, seed: u8, token: &str) -> Result<Client, Value> {
    let (signing, keys) = new_keys(seed);
    let start = handshake(home, json!({ "type": "startPairing" })).await;
    if start["type"] != "signedPairingStart" {
        return Err(start);
    }
    let started = started_from(home, &start);
    let request = seal(&started, &signing, &keys, token);
    let paired = handshake(home, json!({ "type": "pair", "request": request })).await;
    if paired["outcome"] != "paired" {
        return Err(paired);
    }
    assert_eq!(paired["type"], "pairOutcome");
    assert_eq!(paired["controllerId"], CONTROLLER_ID);
    Ok(Client {
        signing,
        keys,
        access_client_id: paired["accessClientId"].as_str().unwrap().to_string(),
        membership_id: paired["membershipId"].as_str().unwrap().to_string(),
        grant: paired["grant"].as_str().unwrap().to_string(),
        pinned: PartyKeys {
            signing_key: started.signing_key,
            encryption_key: started.encryption_key,
        },
    })
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_handshake_over_the_relay_is_refused_before_it_is_read() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    for message in [
        json!({ "type": "startPairing" }),
        json!({ "type": "startPairing", "secret": "recoveryKey" }),
        json!({ "type": "getApprovalStatus", "approvalId": "anything" }),
        json!("not even a handshake"),
    ] {
        let refused = handshake_on(&home, RequestPath::RELAY, message).await;
        assert_eq!(code(&refused), "needs_local_link", "{refused}");
    }
    assert_eq!(
        claim::status(&home.state.db, Utc::now()).await.unwrap(),
        ClaimStatus::Closed
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_first_account_on_a_local_link_claims_the_home_while_its_window_is_open() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    // A Home whose window never opened is not claimable.
    let closed = try_pair_signed(&home, 90, &token("owner-1", "owner@example.com"))
        .await
        .err()
        .expect("a closed window refuses the claim");
    assert_eq!(code(&closed), "claim_window_closed", "{closed}");

    let now = Utc::now();
    claim::open_on_boot(&home.state.db, CONTROLLER_ID, now)
        .await
        .unwrap()
        .expect("first boot opens the window");

    // The first Account to pair becomes the Owner, and the window closes.
    let owner = try_pair_signed(&home, 90, &token("owner-1", "Owner@Example.com"))
        .await
        .expect("the first claim pairs");
    let grant = verify_grant(&owner.grant, CONTROLLER_ID, &owner.pinned.signing_key).unwrap();
    assert_eq!(grant.access_client_id, owner.access_client_id);
    assert_eq!(
        claim::status(&home.state.db, now).await.unwrap(),
        ClaimStatus::Claimed {
            email: Some("owner@example.com".into())
        }
    );
    // The new Owner's Access Client works over sealed requests at once.
    let session = request_on(
        &home,
        link(&home),
        &owner,
        1,
        json!({ "type": "getSession" }),
    )
    .await;
    assert_eq!(session["role"], "owner", "{session}");

    // A claimed Controller refuses any further claim.
    let refused = try_pair_signed(&home, 91, &token("guest-1", "guest@example.com"))
        .await
        .err()
        .unwrap();
    assert_eq!(code(&refused), "not_a_member", "{refused}");
}

/// A signed run on a Local link that keeps the pair request's reply key, as
/// the Access Client does: Core's whole reply, and the key.
pub(super) async fn pair_keeping_reply_key(
    home: &Home,
    seed: u8,
    token: &str,
) -> (Value, [u8; 32]) {
    let (signing, keys) = new_keys(seed);
    let start = handshake(home, json!({ "type": "startPairing" })).await;
    let started = started_from(home, &start);
    let (request, reply_key) = seal_keeping_reply_key(&started, &signing, &keys, token);
    let paired = handshake(home, json!({ "type": "pair", "request": request })).await;
    (paired, reply_key)
}

/// Every setting the Controller keeps, as text.
pub(super) async fn kept_settings(home: &Home) -> String {
    use diesel::prelude::*;
    use nemu_db::schema::settings;
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        settings::table
            .select((settings::key, settings::value))
            .load::<(String, Value)>(conn)
    })
    .await
    .unwrap()
    .unwrap()
    .iter()
    .map(|(key, value)| format!("{key}={value}"))
    .collect::<Vec<_>>()
    .join("\n")
}

/// Every way a key's bytes might be written down.
pub(super) fn spellings(bytes: &[u8]) -> Vec<String> {
    vec![hex::encode(bytes), b64url_encode(bytes)]
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_first_owner_claim_shows_a_recovery_key_once_and_it_recovers_the_owner() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = routed_home().await;
    let convex = FakeConvex::for_home(&home);
    claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap()
        .expect("first boot opens the window");
    let owner_token = token("owner-1", "owner@example.com");

    // The claim's reply carries the Recovery Key, sealed to this pair
    // request, and opens only for this Access Client.
    let (claimed, reply_key) = pair_keeping_reply_key(&home, 92, &owner_token).await;
    assert_eq!(claimed["outcome"], "paired", "{claimed}");
    let access_client_id = claimed["accessClientId"].as_str().unwrap();
    let sealed = b64url_decode(claimed["recoveryKey"].as_str().expect("a Recovery Key")).unwrap();
    let recovery_key =
        recovery_key::open_for_first_owner(&reply_key, CONTROLLER_ID, access_client_id, &sealed)
            .expect("the Recovery Key opens under the pair request's reply key");
    assert!(
        recovery_key::open_for_first_owner(&[0; 32], CONTROLLER_ID, access_client_id, &sealed)
            .is_err()
    );
    let shown = recovery_key.to_display();

    // The Controller keeps neither the Recovery Key nor its Backup wrap key,
    // and nothing it sends Convex carries anything derived from it.
    drain(&home, &convex).await;
    let sent_to_convex = format!("{:?}", convex.received());
    let kept = kept_settings(&home).await;
    let mut secrets = vec![shown.clone(), shown.replace('-', "")];
    secrets.extend(spellings(recovery_key.as_bytes()));
    secrets.extend(spellings(recovery_key.backup_wrap_key().expose_for_test()));
    for secret in &secrets {
        assert!(
            !kept.contains(secret.as_str()),
            "the Controller keeps {secret}"
        );
    }
    secrets.extend(spellings(recovery_key.owner_recovery_secret().as_bytes()));
    for secret in &secrets {
        assert!(
            !sent_to_convex.contains(secret.as_str()),
            "Convex received {secret}"
        );
    }

    // It is shown once: the Owner's next Access Client gets none.
    let (again, _) = pair_keeping_reply_key(&home, 93, &owner_token).await;
    assert_eq!(again["outcome"], "paired", "{again}");
    assert!(again.get("recoveryKey").is_none(), "{again}");

    // From the home network, it authorizes a new Owner Access Client.
    let wrong = try_recover(
        &home,
        &RecoveryKey::generate().to_display(),
        94,
        &owner_token,
    )
    .await
    .unwrap_err();
    assert!(wrong.get("client").is_some(), "{wrong}");
    let recovered = try_recover(&home, &shown.to_lowercase(), 95, &owner_token)
        .await
        .expect("the Recovery Key recovers the Owner");
    assert_eq!(recovered["membershipId"], claimed["membershipId"]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn pairing_with_an_unregistered_controller_says_to_finish_install_first() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::unregistered().await;

    for message in [
        json!({ "type": "startPairing" }),
        json!({ "type": "startPairing", "secret": "recoveryKey" }),
    ] {
        let refused = handshake(&home, message).await;
        assert_eq!(code(&refused), "controller_unregistered", "{refused}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_invited_account_pairs_on_a_local_link_and_another_accounts_token_cannot() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let invited = home
        .member(None, "guest@example.com", "member", "pending")
        .await;

    let stranger = try_pair_signed(&home, 60, &token("stranger", "stranger@example.com"))
        .await
        .err()
        .unwrap();
    assert_eq!(code(&stranger), "not_a_member", "{stranger}");
    let expired = try_pair_signed(&home, 60, &expired_token("guest-1", "guest@example.com"))
        .await
        .err()
        .unwrap();
    assert_eq!(code(&expired), "invalid_account_proof", "{expired}");

    let guest = try_pair_signed(&home, 60, &token("guest-1", "Guest@Example.com"))
        .await
        .expect("the invited Account pairs");
    assert_eq!(guest.membership_id, invited.to_string());
    let session = request_on(
        &home,
        link(&home),
        &guest,
        1,
        json!({ "type": "getSession" }),
    )
    .await;
    assert_eq!(
        session,
        json!({ "type": "session", "role": "member", "features": ["automations"] })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_pair_request_takes_its_run_so_a_replay_finds_none() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let (signing, keys) = new_keys(62);
    let start = handshake(&home, json!({ "type": "startPairing" })).await;
    let started = started_from(&home, &start);
    let request = seal(
        &started,
        &signing,
        &keys,
        &token("owner-1", "owner@example.com"),
    );

    let paired = handshake(&home, json!({ "type": "pair", "request": request })).await;
    assert_eq!(paired["outcome"], "paired", "{paired}");
    let replayed = handshake(&home, json!({ "type": "pair", "request": request })).await;
    assert_eq!(code(&replayed), "pairing_run_not_found", "{replayed}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_members_new_access_client_waits_on_a_local_link_until_their_other_one_approves() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let laptop = pair(&home, 70, identity_body("member-1", "member@example.com")).await;

    let waiting = try_pair_signed(&home, 71, &token("member-1", "member@example.com"))
        .await
        .err()
        .unwrap();
    assert_eq!(waiting["type"], "pairOutcome", "{waiting}");
    assert_eq!(waiting["outcome"], "awaitingApproval", "{waiting}");
    let approval_id = waiting["approvalId"].as_str().unwrap().to_string();
    let status = json!({ "type": "getApprovalStatus", "approvalId": approval_id });
    let pending = handshake(&home, status.clone()).await;
    assert_eq!(pending["type"], "approvalStatus", "{pending}");
    assert_eq!(pending["state"], "pending", "{pending}");

    let decided = request_on(
        &home,
        link(&home),
        &laptop,
        1,
        json!({
            "type": "decideAccessClientApproval",
            "approvalId": approval_id,
            "decision": "approve",
        }),
    )
    .await;
    assert_eq!(decided["type"], "accessClientApproval", "{decided}");

    let approved = handshake(&home, status).await;
    assert_eq!(approved["state"], "approved", "{approved}");
    assert_eq!(approved["controllerId"], CONTROLLER_ID);
    let signing_key = home
        .state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes();
    let grant = verify_grant(
        approved["grant"].as_str().unwrap(),
        CONTROLLER_ID,
        &signing_key,
    )
    .unwrap();
    assert_eq!(grant.access_client_id, approved["accessClientId"]);
    assert_eq!(grant.membership_id, laptop.membership_id);
}

/// The Recovery Key these tests keep, as the Owner types it.
fn known_recovery_key() -> String {
    RecoveryKey::from_bytes([7; 20]).to_display()
}

/// Has the Home keep [`known_recovery_key`], as a First-Owner claim would.
pub(super) async fn keep_recovery_key(home: &Home) -> String {
    nemu_home::test_support::keep_recovery_key(&home.state, &RecoveryKey::from_bytes([7; 20]))
        .await;
    known_recovery_key()
}

/// Recovery Key recovery on a Local link: a CPace run, then its key
/// exchange with the Account's token sealed to the run's signed start, then
/// its confirmation.
pub(super) async fn try_recover(
    home: &Home,
    recovery_key: &str,
    seed: u8,
    pairing_token: &str,
) -> Result<Value, Value> {
    let token = pairing_token.to_string();
    try_recover_with(home, recovery_key, seed, move |started| {
        json!({ "clientLabel": "phone", "sealedToken": seal_token(started, &token) })
    })
    .await
}

fn seal_token(started: &Started, pairing_token: &str) -> Value {
    json!(
        local_pairing::seal_recovery_token_with_ikm(&started.start(), pairing_token, &[7; 32])
            .unwrap()
    )
}

/// [`try_recover`] with the key exchange's fields besides the CPace message
/// built whole from the run's signed start, so a test can leave one out or
/// add one.
async fn try_recover_with(
    home: &Home,
    recovery_key: &str,
    seed: u8,
    claims: impl FnOnce(&Started) -> Value,
) -> Result<Value, Value> {
    let (_, keys) = new_keys(seed);
    let run = handshake(
        home,
        json!({ "type": "startPairing", "secret": "recoveryKey" }),
    )
    .await;
    if run["type"] != "recoveryPairingStart" {
        return Err(run);
    }
    assert_eq!(run["controllerId"], CONTROLLER_ID);
    let started = started_from(home, &run["start"]);
    let run_id = run["runId"].as_str().unwrap().to_string();
    assert_eq!(started.run_id, run_id);
    let claims = claims(&started);
    let sid = b64url_decode(run["sid"].as_str().unwrap()).unwrap();
    // A typed key that doesn't parse still runs, with its text as the
    // password, so it fails as a wrong key does.
    let prs = RecoveryKey::parse(recovery_key)
        .map(|key| key.owner_recovery_secret().as_bytes().to_vec())
        .unwrap_or_else(|_| recovery_key.as_bytes().to_vec());
    let context = PairingContext {
        prs: &prs,
        controller_id: CONTROLLER_ID,
        sid: &sid,
    };
    let (initiator, message) = Initiator::start(&context, &keys);
    let mut exchange = json!({
        "type": "exchangePairingKeys",
        "runId": run_id,
        "ya": b64url_encode(&message.ya),
        "adA": b64url_encode(&message.ad_a),
    });
    for (field, value) in claims.as_object().unwrap() {
        exchange[field] = value.clone();
    }
    let reply = handshake(home, exchange).await;
    if reply["type"] != "pairingKeys" {
        return Err(reply);
    }
    let field = |name: &str| b64url_decode(reply[name].as_str().unwrap()).unwrap();
    let outcome = initiator
        .finish(&nemu_home::relay_crypto::cpace::ResponderMessage {
            yb: field("yb").try_into().unwrap(),
            ad_b: field("adB"),
            tag_b: field("tagB").try_into().unwrap(),
        })
        .map_err(|error: CpaceError| json!({ "client": error.to_string() }))?;
    let paired = handshake(
        home,
        json!({
            "type": "confirmPairing",
            "runId": run_id,
            "tagA": b64url_encode(&outcome.tag_a),
        }),
    )
    .await;
    if paired["type"] != "paired" {
        return Err(paired);
    }
    Ok(paired)
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_recovery_key_pairs_only_a_new_owner_access_client_on_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner_id = home
        .member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let owner_token = token("owner-1", "owner@example.com");

    let unavailable = try_recover(&home, &known_recovery_key(), 18, &owner_token)
        .await
        .unwrap_err();
    assert_eq!(code(&unavailable), "recovery_unavailable", "{unavailable}");
    let recovery_key = &keep_recovery_key(&home).await;

    let member = try_recover(
        &home,
        recovery_key,
        19,
        &token("member-1", "member@example.com"),
    )
    .await
    .unwrap_err();
    assert_eq!(code(&member), "owner_required", "{member}");
    let wrong_key = try_recover(&home, "WXYZ-WXYZ-WXYZ-WXYZ", 20, &owner_token)
        .await
        .unwrap_err();
    assert!(wrong_key.get("client").is_some(), "{wrong_key}");

    let paired = try_recover(&home, recovery_key, 21, &owner_token)
        .await
        .expect("the Recovery Key pairs the Owner");
    assert_eq!(paired["controllerId"], CONTROLLER_ID);
    assert_eq!(paired["membershipId"], owner_id.to_string());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_recovery_run_takes_the_pairing_token_only_sealed_to_its_own_start() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let recovery_key = &keep_recovery_key(&home).await;
    let owner_token = token("owner-1", "owner@example.com");

    // A token in the clear, as a passive listener on the Local link would
    // read it, is never accepted.
    let plain = owner_token.clone();
    let clear = try_recover_with(
        &home,
        recovery_key,
        22,
        move |_| json!({ "clientLabel": "phone", "pairingToken": plain }),
    )
    .await
    .unwrap_err();
    assert_eq!(code(&clear), "protocol_mismatch", "{clear}");

    // A token sealed to another run's start doesn't open in this one.
    let other = handshake(
        &home,
        json!({ "type": "startPairing", "secret": "recoveryKey" }),
    )
    .await;
    let other_run = started_from(&home, &other["start"]);
    let replayed = seal_token(&other_run, &owner_token);
    let moved = try_recover_with(
        &home,
        recovery_key,
        23,
        move |_| json!({ "clientLabel": "phone", "sealedToken": replayed }),
    )
    .await
    .unwrap_err();
    assert_eq!(code(&moved), "invalid_pairing_message", "{moved}");

    try_recover(&home, recovery_key, 24, &owner_token)
        .await
        .expect("a token sealed to the run's own start pairs the Owner");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_recovery_run_without_a_verified_account_takes_no_guess() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let recovery_key = &keep_recovery_key(&home).await;

    // The Account is the verified token's, never one the client names. A
    // missing, empty, forged or expired token is refused however often it
    // is tried, and none of those runs spends a Recovery Key guess.
    let owner_token = token("owner-1", "owner@example.com");
    let forged = format!("{}x", &owner_token[..owner_token.len() - 1]);
    let expired = expired_token("owner-1", "owner@example.com");
    for _ in 0..=MAX_RECOVERY_ATTEMPTS {
        for bad in ["", "not-a-jwt", forged.as_str(), expired.as_str()] {
            let refused = try_recover(&home, recovery_key, 19, bad).await.unwrap_err();
            assert_eq!(code(&refused), "invalid_account_proof", "{refused}");
        }
        let missing = try_recover_with(
            &home,
            recovery_key,
            19,
            |_| json!({ "clientLabel": "phone" }),
        )
        .await
        .unwrap_err();
        assert_eq!(code(&missing), "protocol_mismatch", "{missing}");
        let claimed = try_recover_with(&home, recovery_key, 19, |started| {
            json!({
                "clientLabel": "phone",
                "sealedToken": seal_token(started, &token("member-1", "member@example.com")),
                "userId": "owner-1",
                "email": "owner@example.com",
            })
        })
        .await
        .unwrap_err();
        assert_eq!(code(&claimed), "protocol_mismatch", "{claimed}");
    }

    let paired = try_recover(&home, recovery_key, 20, &owner_token)
        .await
        .expect("no refused run spent a guess");
    assert_eq!(paired["controllerId"], CONTROLLER_ID);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_wrong_recovery_key_fails_on_the_client_and_runs_out_of_guesses() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let recovery_key = &keep_recovery_key(&home).await;
    let owner_token = token("owner-1", "owner@example.com");

    for _ in 0..MAX_RECOVERY_ATTEMPTS {
        let wrong = try_recover(&home, "WXYZ-WXYZ-WXYZ-WXYZ", 3, &owner_token)
            .await
            .unwrap_err();
        assert_eq!(
            wrong,
            json!({ "client": CpaceError::ConfirmationFailed.to_string() })
        );
    }
    // Every run took a guess, so even the right key is now refused.
    let refused = try_recover(&home, recovery_key, 3, &owner_token)
        .await
        .unwrap_err();
    assert_eq!(code(&refused), "too_many_attempts", "{refused}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn confirming_a_run_core_never_started_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    let refused = handshake(
        &home,
        json!({
            "type": "confirmPairing",
            "runId": uuid::Uuid::new_v4().to_string(),
            "tagA": "AA",
        }),
    )
    .await;

    assert_eq!(code(&refused), "pairing_run_not_found", "{refused}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_and_a_member_read_the_same_system_status_on_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    household.sample().await;
    let member = pair(
        &household.home,
        83,
        identity_body("member-1", "member@example.com"),
    )
    .await;
    let ask = json!({ "type": "getSystemStatus" });

    let as_owner = request_on(
        &household.home,
        link(&household.home),
        &household.owner,
        1,
        ask.clone(),
    )
    .await;
    let as_member = request_on(&household.home, link(&household.home), &member, 1, ask).await;
    assert_eq!(as_owner["type"], "systemStatus", "{as_owner}");
    assert_eq!(as_owner, as_member);
    let over_relay = request_on(
        &household.home,
        RequestPath::RELAY,
        &household.owner,
        2,
        json!({ "type": "getSystemStatus" }),
    )
    .await;
    assert_eq!(over_relay["metrics"], as_owner["metrics"]);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn claiming_on_a_local_link_publishes_a_signed_active_projection_and_leaving_ends_one() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = routed_home().await;
    let convex = FakeConvex::for_home(&home);
    assert_eq!(drain(&home, &convex).await, 0);
    claim::open_on_boot(
        &home.state.db,
        CONTROLLER_ID,
        Utc::now() - Duration::minutes(1),
    )
    .await
    .unwrap();

    let owner = try_pair_signed(&home, 64, &token("owner-1", "owner@example.com"))
        .await
        .expect("the claim pairs");
    assert!(drain(&home, &convex).await > 0);
    let projection = convex.latest(&owner.membership_id).unwrap();
    assert_eq!(
        routing(&projection),
        ("owner-1", MembershipRoutingState::Active, 1)
    );
    assert_eq!(
        projection.access_client_ids,
        std::slice::from_ref(&owner.access_client_id)
    );

    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let member = pair(&home, 65, identity_body("member-1", "member@example.com")).await;
    drain(&home, &convex).await;
    let left = request_on(
        &home,
        link(&home),
        &member,
        1,
        json!({ "type": "leaveHome" }),
    )
    .await;
    assert_eq!(left, json!({ "type": "commandResult", "ok": true }));
    drain(&home, &convex).await;
    assert_eq!(
        convex.latest(&member.membership_id).unwrap().state,
        MembershipRoutingState::Ended
    );
}
