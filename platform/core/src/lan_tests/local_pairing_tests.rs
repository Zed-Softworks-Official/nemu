//! Local pairing without a Pairing code (ADR-0039, NEM-163), through Core's
//! HTTP router: the signed start, the sealed pair request, Account proof with
//! a `nemu-pairing` token, and Invitation acceptance by pairing. The Access
//! Client side runs on Core's own envelope code, which the shared wire
//! vectors tie to the TypeScript client. Clerk's JWKS is a fixed test double.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;

use axum::http::StatusCode;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rand::Rng;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde_json::{Value, json};

use super::local_access_tests::{
    CONTROLLER_ID, Client, Home, identity_body, new_keys, open_session, pair,
};
use nemu_home::account_proof::{AccountProofConfig, AccountVerifier, StaticJwks, parse_jwks};
use nemu_home::relay_crypto::cpace::PartyKeys;
use nemu_home::relay_crypto::grant::verify_grant;
use nemu_home::relay_crypto::hpke;
use nemu_home::relay_crypto::local_pairing::{
    self, NONCE_LEN, PairRequest, PairingStart, REQUEST_INFO, SealedPairRequest,
};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_decode_32, b64url_encode};

const ISSUER: &str = "https://clerk.nemu.test";
const KEY_A: &[u8] = include_bytes!("../../../home/fixtures/clerk-test-rsa-a.der");
const KEY_B: &[u8] = include_bytes!("../../../home/fixtures/clerk-test-rsa-b.der");
const JWKS: &[u8] = include_bytes!("../../../home/fixtures/clerk-test-jwks.json");

/// Trusts only `test-key-a` from the fixture JWKS.
pub(crate) fn test_account_verifier() -> AccountVerifier {
    let keys = parse_jwks(JWKS)
        .unwrap()
        .into_iter()
        .filter(|key| key.kid == "test-key-a")
        .collect();
    AccountVerifier::new(AccountProofConfig {
        issuer: ISSUER.to_string(),
        jwks: Arc::new(StaticJwks::new(keys)),
    })
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn sign_token(der: &[u8], claims: &Value) -> String {
    let key = RsaKeyPair::from_der(der).unwrap();
    let header = json!({ "alg": "RS256", "kid": "test-key-a", "typ": "JWT" });
    let input = format!(
        "{}.{}",
        b64url_encode(header.to_string().as_bytes()),
        b64url_encode(claims.to_string().as_bytes())
    );
    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(
        &RSA_PKCS1_SHA256,
        &SystemRandom::new(),
        input.as_bytes(),
        &mut signature,
    )
    .unwrap();
    format!("{input}.{}", b64url_encode(&signature))
}

fn claims(user_id: &str, email: &str) -> Value {
    json!({
        "iss": ISSUER,
        "aud": "nemu-pairing",
        "sub": user_id,
        "email": email,
        "email_verified": true,
        "name": "Grace Hopper",
        "iat": now() - 10,
        "nbf": now() - 10,
        "exp": now() + 60,
    })
}

/// A valid `nemu-pairing` token for the Account.
pub(super) fn token(user_id: &str, email: &str) -> String {
    sign_token(KEY_A, &claims(user_id, email))
}

/// A correctly signed `nemu-pairing` token for the Account that has expired.
pub(super) fn expired_token(user_id: &str, email: &str) -> String {
    let mut claims = claims(user_id, email);
    claims["exp"] = json!(now() - 120);
    sign_token(KEY_A, &claims)
}

/// The Controller's signed start, checked as the Access Client checks it.
pub(super) struct Started {
    pub(super) run_id: String,
    pub(super) controller_id: String,
    pub(super) nonce: [u8; NONCE_LEN],
    pub(super) signing_key: [u8; 32],
    pub(super) encryption_key: [u8; 32],
}

impl Started {
    fn start(&self) -> PairingStart<'_> {
        PairingStart {
            run_id: &self.run_id,
            controller_id: &self.controller_id,
            nonce: &self.nonce,
            signing_key: &self.signing_key,
            encryption_key: &self.encryption_key,
        }
    }
}

pub(super) async fn start(home: &Home) -> Started {
    let (status, body) = home.call("POST", "/api/pairing/runs", None, None).await;
    assert_eq!(status, StatusCode::CREATED);
    started_from(home, &body)
}

/// The signed start in `body`, checked as the Access Client checks it.
pub(super) fn started_from(home: &Home, body: &Value) -> Started {
    let field = |name: &str| body[name].as_str().unwrap().to_string();
    let started = Started {
        run_id: field("runId"),
        controller_id: field("controllerId"),
        nonce: b64url_decode(&field("nonce")).unwrap().try_into().unwrap(),
        signing_key: b64url_decode_32(&field("signingKey")).unwrap(),
        encryption_key: b64url_decode_32(&field("encryptionKey")).unwrap(),
    };
    // The keys are the Controller's own, and its identity key signed them.
    assert_eq!(started.controller_id, CONTROLLER_ID);
    assert_eq!(
        started.signing_key,
        home.state
            .identity
            .keypair
            .signing_key
            .verifying_key()
            .to_bytes()
    );
    assert_eq!(
        started.encryption_key,
        home.state.identity.encryption_key.public_key
    );
    let signature: [u8; 64] = b64url_decode(&field("signature"))
        .unwrap()
        .try_into()
        .unwrap();
    VerifyingKey::from_bytes(&started.signing_key)
        .unwrap()
        .verify_strict(
            &local_pairing::start_message(&started.start()),
            &Signature::from_bytes(&signature),
        )
        .unwrap();
    started
}

fn ikm() -> [u8; 32] {
    let mut ikm = [0u8; 32];
    rand::rng().fill_bytes(&mut ikm);
    ikm
}

fn request(keys: &PartyKeys, token: &str) -> PairRequest {
    PairRequest {
        pairing_token: token.to_string(),
        signing_key: keys.signing_key,
        encryption_key: keys.encryption_key,
        label: "new phone".to_string(),
    }
}

pub(super) fn seal(
    started: &Started,
    signing: &SigningKey,
    keys: &PartyKeys,
    token: &str,
) -> SealedPairRequest {
    local_pairing::seal_with_ikm(&started.start(), &request(keys, token), signing, &ikm()).unwrap()
}

/// Posts a sealed request; on refusal, the status and error code.
pub(super) async fn send(
    home: &Home,
    run_id: &str,
    sealed: &SealedPairRequest,
) -> Result<Value, (StatusCode, String)> {
    let (status, body) = home
        .call(
            "POST",
            &format!("/api/pairing/runs/{run_id}/pair"),
            None,
            Some(serde_json::to_value(sealed).unwrap()),
        )
        .await;
    if status != StatusCode::OK {
        return Err((
            status,
            body["error"]["code"].as_str().unwrap_or("").to_string(),
        ));
    }
    Ok(body)
}

pub(super) async fn try_pair_signed(
    home: &Home,
    seed: u8,
    token: &str,
) -> Result<Client, (StatusCode, String)> {
    let (signing, keys) = new_keys(seed);
    let started = start(home).await;
    let paired = send(
        home,
        &started.run_id,
        &seal(&started, &signing, &keys, token),
    )
    .await?;
    assert_eq!(paired["outcome"], "paired");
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

pub(super) fn refused(status: StatusCode, code: &str) -> Option<(StatusCode, String)> {
    Some((status, code.to_string()))
}

/// A Home with an active Owner and a pending Invitation for
/// `guest@example.com`.
async fn home_with_invitation() -> (Home, uuid::Uuid) {
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let invited = home
        .member(None, "guest@example.com", "member", "pending")
        .await;
    (home, invited)
}

/// A Local session for the Owner.
async fn owner_session(home: &Home, seed: u8) -> String {
    let owner = pair(home, seed, identity_body("owner-1", "owner@example.com")).await;
    open_session(home, &owner).await.unwrap()
}

pub(super) async fn audit_records(home: &Home, session: &str) -> Vec<Value> {
    let (status, body) = home.call("GET", "/api/audit", Some(session), None).await;
    assert_eq!(status, StatusCode::OK);
    body["records"].as_array().unwrap().clone()
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_invited_account_pairs_by_its_verified_token_and_the_acceptance_is_audited() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;

    // The token's email matches the Invitation whatever its case.
    let guest = try_pair_signed(&home, 60, &token("guest-1", "Guest@Example.com"))
        .await
        .unwrap();
    assert_eq!(guest.membership_id, invited.to_string());
    assert_eq!(
        guest.pinned.signing_key,
        home.state
            .identity
            .keypair
            .signing_key
            .verifying_key()
            .to_bytes()
    );
    let grant = verify_grant(&guest.grant, CONTROLLER_ID, &guest.pinned.signing_key).unwrap();
    assert_eq!(grant.access_client_id, guest.access_client_id);
    assert_eq!(grant.membership_id, guest.membership_id);
    assert_eq!(
        (grant.signing_key, grant.encryption_key),
        (guest.keys.signing_key, guest.keys.encryption_key)
    );

    // The Membership is active for the token's Account.
    let session = open_session(&home, &guest).await.unwrap();
    let (status, body) = home.call("GET", "/api/session", Some(&session), None).await;
    assert_eq!(
        (status, body),
        (StatusCode::OK, json!({ "role": "member" }))
    );
    let owner = owner_session(&home, 61).await;
    let (_, members) = home.call("GET", "/api/members", Some(&owner), None).await;
    let member = members["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["id"] == invited.to_string())
        .unwrap();
    assert_eq!(member["status"], "active");
    assert_eq!(member["userId"], "guest-1");
    assert_eq!(member["displayName"], "Grace Hopper");

    // The acceptance and the pairing are both in the Audit log.
    let records = audit_records(&home, &owner).await;
    let accepted = records
        .iter()
        .find(|record| {
            record["kind"] == "membership_change"
                && record["detail"]["memberId"] == invited.to_string()
        })
        .expect("an acceptance record");
    assert_eq!(accepted["actorUserId"], "guest-1");
    assert_eq!(accepted["detail"]["action"], "accept_invitation");
    assert_eq!(accepted["detail"]["method"], "pairing");
    let paired = records
        .iter()
        .find(|record| {
            record["kind"] == "access_client_paired"
                && record["detail"]["accessClientId"] == guest.access_client_id
        })
        .expect("a pairing record");
    assert_eq!(paired["actorUserId"], "guest-1");
    assert_eq!(paired["detail"]["method"], "invitation");
    assert_eq!(paired["detail"]["label"], "new phone");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_token_for_another_account_cannot_accept_the_invitation() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;

    assert_eq!(
        try_pair_signed(&home, 62, &token("stranger-1", "stranger@example.com"))
            .await
            .err(),
        refused(StatusCode::FORBIDDEN, "not_a_member")
    );
    // The invited user ID with someone else's email is still someone else:
    // only the token's email matches an Invitation.
    assert_eq!(
        try_pair_signed(&home, 63, &token("guest-1", "stranger@example.com"))
            .await
            .err(),
        refused(StatusCode::FORBIDDEN, "not_a_member")
    );

    // The client can't name an Account: identity fields are not accepted.
    let (signing, keys) = new_keys(64);
    let started = start(&home).await;
    let mut body = serde_json::to_value(seal(
        &started,
        &signing,
        &keys,
        &token("x", "x@example.com"),
    ))
    .unwrap();
    body["userId"] = json!("guest-1");
    body["email"] = json!("guest@example.com");
    let (status, _) = home
        .call(
            "POST",
            &format!("/api/pairing/runs/{}/pair", started.run_id),
            None,
            Some(body),
        )
        .await;
    assert!(status.is_client_error());

    // Nothing was spent: the invited Account still accepts.
    let guest = try_pair_signed(&home, 65, &token("guest-1", "guest@example.com"))
        .await
        .unwrap();
    assert_eq!(guest.membership_id, invited.to_string());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_nemu_pairing_token_pairs_and_a_convex_token_is_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;

    // The token Convex receives on every call can't pair (ADR-0039).
    let mut convex = claims("guest-1", "guest@example.com");
    convex["aud"] = json!("convex");
    assert_eq!(
        try_pair_signed(&home, 71, &sign_token(KEY_A, &convex))
            .await
            .err(),
        refused(StatusCode::UNAUTHORIZED, "invalid_account_proof")
    );

    let mut pairing = claims("guest-1", "guest@example.com");
    pairing["aud"] = json!("nemu-pairing");
    let guest = try_pair_signed(&home, 72, &sign_token(KEY_A, &pairing))
        .await
        .unwrap();
    assert_eq!(guest.membership_id, invited.to_string());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn expired_forged_and_unverified_tokens_are_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _) = home_with_invitation().await;
    let invalid = refused(StatusCode::UNAUTHORIZED, "invalid_account_proof");

    let mut expired = claims("guest-1", "guest@example.com");
    expired["exp"] = json!(now() - 120);
    assert_eq!(
        try_pair_signed(&home, 66, &sign_token(KEY_A, &expired))
            .await
            .err(),
        invalid
    );
    // Signed by a key Clerk never published, under Clerk's key ID.
    let forged = sign_token(KEY_B, &claims("guest-1", "guest@example.com"));
    assert_eq!(try_pair_signed(&home, 67, &forged).await.err(), invalid);
    let mut other_audience = claims("guest-1", "guest@example.com");
    other_audience["aud"] = json!("not-nemu-pairing");
    assert_eq!(
        try_pair_signed(&home, 68, &sign_token(KEY_A, &other_audience))
            .await
            .err(),
        invalid
    );
    let mut unverified = claims("guest-1", "guest@example.com");
    unverified["email_verified"] = json!(false);
    assert_eq!(
        try_pair_signed(&home, 69, &sign_token(KEY_A, &unverified))
            .await
            .err(),
        invalid
    );
    assert_eq!(try_pair_signed(&home, 70, "not.a.jwt").await.err(), invalid);

    // A valid token still accepts afterwards.
    try_pair_signed(&home, 71, &token("guest-1", "guest@example.com"))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn tombstoned_keys_are_refused_before_authority() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _) = home_with_invitation().await;
    let guest = try_pair_signed(&home, 72, &token("guest-1", "guest@example.com"))
        .await
        .unwrap();
    let owner = owner_session(&home, 73).await;
    let (status, _) = home
        .call(
            "DELETE",
            &format!("/api/access-clients/{}", guest.access_client_id),
            Some(&owner),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // A second Invitation would authorize this Account, but not these keys.
    home.member(None, "guest2@example.com", "member", "pending")
        .await;
    assert_eq!(
        try_pair_signed(&home, 72, &token("guest-2", "guest2@example.com"))
            .await
            .err(),
        refused(StatusCode::FORBIDDEN, "tombstoned_access_client")
    );
    // Even with no valid token, tombstoned keys are refused as such.
    assert_eq!(
        try_pair_signed(&home, 72, "not.a.jwt").await.err(),
        refused(StatusCode::FORBIDDEN, "tombstoned_access_client")
    );
    // Fresh keys pair, so the Invitation was never spent.
    try_pair_signed(&home, 74, &token("guest-2", "guest2@example.com"))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn forged_proofs_reused_nonces_and_replays_are_refused() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, _) = home_with_invitation().await;
    let guest_token = token("guest-1", "guest@example.com");
    let (signing, keys) = new_keys(75);

    // The transcript is signed by a key other than the one it binds.
    let started = start(&home).await;
    let impostor = SigningKey::from_bytes(&[99u8; 32]);
    assert_eq!(
        send(
            &home,
            &started.run_id,
            &seal(&started, &impostor, &keys, &guest_token)
        )
        .await
        .err(),
        refused(StatusCode::UNAUTHORIZED, "invalid_pair_proof")
    );

    // A request carrying an earlier run's nonce, sealed and signed for this
    // run, is refused.
    let earlier = start(&home).await;
    let current = start(&home).await;
    let request = request(&keys, &guest_token);
    let proof = signing
        .sign(&local_pairing::proof_message(&current.start(), &request))
        .to_bytes();
    let (enc, mut ctx) =
        hpke::setup_base_sender_with_ikm(&current.encryption_key, REQUEST_INFO, &ikm()).unwrap();
    let ciphertext = ctx.seal(
        &local_pairing::start_message(&current.start()),
        &local_pairing::encode_payload(&earlier.start(), &request, &proof),
    );
    let reused = SealedPairRequest {
        run_id: current.run_id.clone(),
        enc: b64url_encode(&enc),
        ciphertext: b64url_encode(&ciphertext),
    };
    assert_eq!(
        send(&home, &current.run_id, &reused).await.err(),
        refused(StatusCode::BAD_REQUEST, "invalid_pair_request")
    );
    // A request sealed for the earlier run doesn't open for another one.
    let for_earlier = seal(&earlier, &signing, &keys, &guest_token);
    let other = start(&home).await;
    let mut moved = for_earlier.clone();
    moved.run_id = other.run_id.clone();
    assert_eq!(
        send(&home, &other.run_id, &moved).await.err(),
        refused(StatusCode::BAD_REQUEST, "invalid_pair_request")
    );

    // A valid request pairs once; its replay finds no run.
    assert!(send(&home, &earlier.run_id, &for_earlier).await.is_ok());
    assert_eq!(
        send(&home, &earlier.run_id, &for_earlier).await.err(),
        refused(StatusCode::NOT_FOUND, "pairing_run_not_found")
    );
    // A CPace run, or an unknown one, takes no sealed request.
    let (_, cpace) = home
        .call(
            "POST",
            "/api/pairing/runs",
            None,
            Some(json!({ "secret": "recoveryKey" })),
        )
        .await;
    let cpace_run = cpace["runId"].as_str().unwrap();
    let (signing, keys) = new_keys(76);
    let mut sealed = seal(&start(&home).await, &signing, &keys, &guest_token);
    sealed.run_id = cpace_run.to_string();
    assert_eq!(
        send(&home, cpace_run, &sealed).await.err(),
        refused(StatusCode::NOT_FOUND, "pairing_run_not_found")
    );
    assert_eq!(
        send(&home, &uuid::Uuid::new_v4().to_string(), &sealed)
            .await
            .err(),
        refused(StatusCode::NOT_FOUND, "pairing_run_not_found")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn claims_and_existing_members_wait_for_their_own_authority() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    // With no Members, the First-Owner claim needs the Claim window, which
    // this Home never opened (claim_window_tests covers the claim itself).
    assert_eq!(
        try_pair_signed(&home, 77, &token("owner-1", "owner@example.com"))
            .await
            .err(),
        refused(StatusCode::FORBIDDEN, "claim_window_closed")
    );

    // An existing Member's new Access Client waits for an Access Client
    // approval (`approval_tests`) and gets no grant yet, even with no Access
    // Client of its own: an Owner approves it. An Owner's does not wait.
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let (signing, keys) = new_keys(78);
    let started = start(&home).await;
    let waiting = send(
        &home,
        &started.run_id,
        &seal(
            &started,
            &signing,
            &keys,
            &token("member-1", "member@example.com"),
        ),
    )
    .await
    .unwrap();
    assert_eq!(waiting["outcome"], "awaitingApproval");
    assert!(waiting.get("grant").is_none());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_pairs_on_account_authority_without_an_approval() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = home
        .member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;

    // The Owner's Account and LAN presence are the authority (ADR-0039),
    // whether or not the Membership has an Access Client: the second
    // browser stands in for one whose stored keys were lost, which leaves
    // the first Access Client on the Controller.
    for seed in [79, 80] {
        let browser = try_pair_signed(&home, seed, &token("owner-1", "owner@example.com"))
            .await
            .unwrap();
        assert_eq!(browser.membership_id, owner.to_string());
        let grant =
            verify_grant(&browser.grant, CONTROLLER_ID, &browser.pinned.signing_key).unwrap();
        assert_eq!(grant.access_client_id, browser.access_client_id);
        let session = open_session(&home, &browser).await.unwrap();
        let (status, body) = home.call("GET", "/api/session", Some(&session), None).await;
        assert_eq!((status, body), (StatusCode::OK, json!({ "role": "owner" })));

        let records = audit_records(&home, &session).await;
        let paired = records
            .iter()
            .find(|record| {
                record["kind"] == "access_client_paired"
                    && record["detail"]["accessClientId"] == browser.access_client_id
            })
            .expect("a pairing record");
        assert_eq!(paired["actorUserId"], "owner-1");
        assert_eq!(paired["detail"]["method"], "owner");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_controller_without_an_account_verifier_refuses_to_pair() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (mut home, _) = home_with_invitation().await;
    home.state.account_verifier = None;
    let home = home.rebuilt();
    assert_eq!(
        try_pair_signed(&home, 79, &token("guest-1", "guest@example.com"))
            .await
            .err(),
        refused(StatusCode::SERVICE_UNAVAILABLE, "account_proof_unavailable")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_refused_bind_leaves_the_invitation_pending() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;
    // The Owner's Access Client already holds the keys of seed 80.
    owner_session(&home, 80).await;

    assert_eq!(
        try_pair_signed(&home, 80, &token("guest-1", "guest@example.com"))
            .await
            .err(),
        refused(StatusCode::CONFLICT, "access_client_keys_in_use")
    );
    let invitation = nemu_home::pairing::members::get_member(&home.state.db, invited)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(invitation.status, "pending");
    assert_eq!(invitation.user_id, None);
    let owner = owner_session(&home, 81).await;
    assert!(!audit_records(&home, &owner).await.iter().any(|record| {
        record["detail"]["action"] == "accept_invitation"
            && record["detail"]["memberId"] == invited.to_string()
    }));

    // The Invitation was never spent: fresh keys accept it.
    let guest = try_pair_signed(&home, 82, &token("guest-1", "guest@example.com"))
        .await
        .unwrap();
    assert_eq!(guest.membership_id, invited.to_string());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_a_pending_invitation_activates() {
    use nemu_home::pairing::members::{activate_member, delete_member, get_member};

    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;
    let db = &home.state.db;

    // An Owner revoked the Invitation after the pairing read it.
    delete_member(db, invited, None).await.unwrap();
    assert!(
        activate_member(db, invited, "guest-1", None, None)
            .await
            .is_err()
    );
    assert!(get_member(db, invited).await.unwrap().is_none());

    // An active Membership is not an Invitation either.
    let active = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    assert!(
        activate_member(db, active, "someone-else", None, None)
            .await
            .is_err()
    );
    let member = get_member(db, active).await.unwrap().unwrap();
    assert_eq!(member.user_id.as_deref(), Some("member-1"));
}
