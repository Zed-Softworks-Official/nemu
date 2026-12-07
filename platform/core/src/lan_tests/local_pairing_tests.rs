
use std::sync::Arc;

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rand::Rng;
use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Client, Home, code, done, identity_body, new_keys, pair};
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

pub(super) fn token(user_id: &str, email: &str) -> String {
    sign_token(KEY_A, &claims(user_id, email))
}

pub(super) fn expired_token(user_id: &str, email: &str) -> String {
    let mut claims = claims(user_id, email);
    claims["exp"] = json!(now() - 120);
    sign_token(KEY_A, &claims)
}

pub(super) struct Started {
    pub(super) run_id: String,
    pub(super) controller_id: String,
    pub(super) nonce: [u8; NONCE_LEN],
    pub(super) signing_key: [u8; 32],
    pub(super) encryption_key: [u8; 32],
}

impl Started {
    pub(super) fn start(&self) -> PairingStart<'_> {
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
    let body = home.handshake(json!({ "type": "startPairing" })).await;
    assert_eq!(body["type"], "signedPairingStart", "{body}");
    started_from(home, &body)
}

pub(super) fn started_from(home: &Home, body: &Value) -> Started {
    let field = |name: &str| body[name].as_str().unwrap().to_string();
    let started = Started {
        run_id: field("runId"),
        controller_id: field("controllerId"),
        nonce: b64url_decode(&field("nonce")).unwrap().try_into().unwrap(),
        signing_key: b64url_decode_32(&field("signingKey")).unwrap(),
        encryption_key: b64url_decode_32(&field("encryptionKey")).unwrap(),
    };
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

pub(super) fn seal_keeping_reply_key(
    started: &Started,
    signing: &SigningKey,
    keys: &PartyKeys,
    token: &str,
) -> (SealedPairRequest, [u8; 32]) {
    local_pairing::seal_keeping_reply_key_with_ikm(
        &started.start(),
        &request(keys, token),
        signing,
        &ikm(),
    )
    .unwrap()
}

pub(super) async fn send(home: &Home, sealed: &SealedPairRequest) -> Result<Value, String> {
    let reply = home
        .handshake(json!({ "type": "pair", "request": sealed }))
        .await;
    if reply["type"] != "pairOutcome" {
        return Err(code(&reply).to_string());
    }
    Ok(reply)
}

pub(super) async fn try_pair_signed(home: &Home, seed: u8, token: &str) -> Result<Client, String> {
    let (signing, keys) = new_keys(seed);
    let started = start(home).await;
    let paired = send(home, &seal(&started, &signing, &keys, token)).await?;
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

pub(super) fn refused(code: &str) -> Option<String> {
    Some(code.to_string())
}

async fn home_with_invitation() -> (Home, uuid::Uuid) {
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let invited = home
        .member(None, "guest@example.com", "member", "pending")
        .await;
    (home, invited)
}

async fn owner(home: &Home, seed: u8) -> Client {
    pair(home, seed, identity_body("owner-1", "owner@example.com")).await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_invited_account_pairs_by_its_verified_token_and_the_acceptance_is_audited() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;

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

    assert_eq!(
        home.ask(&guest, json!({ "type": "getSession" })).await,
        json!({ "type": "session", "role": "member", "features": ["automations"] })
    );
    let owner = owner(&home, 61).await;
    let members = home.ask(&owner, json!({ "type": "listMembers" })).await;
    let member = members["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["id"] == invited.to_string())
        .unwrap();
    assert_eq!(member["status"], "active");
    assert_eq!(member["userId"], "guest-1");
    assert_eq!(member["displayName"], "Grace Hopper");

    let records = home.audit_records().await;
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
        refused("not_a_member")
    );
    assert_eq!(
        try_pair_signed(&home, 63, &token("guest-1", "stranger@example.com"))
            .await
            .err(),
        refused("not_a_member")
    );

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
    let refused = home
        .handshake(json!({ "type": "pair", "request": body }))
        .await;
    assert_eq!(code(&refused), "protocol_mismatch", "{refused}");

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

    let mut convex = claims("guest-1", "guest@example.com");
    convex["aud"] = json!("convex");
    assert_eq!(
        try_pair_signed(&home, 71, &sign_token(KEY_A, &convex))
            .await
            .err(),
        refused("invalid_account_proof")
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
    let invalid = refused("invalid_account_proof");

    let mut expired = claims("guest-1", "guest@example.com");
    expired["exp"] = json!(now() - 120);
    assert_eq!(
        try_pair_signed(&home, 66, &sign_token(KEY_A, &expired))
            .await
            .err(),
        invalid
    );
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
    let owner = owner(&home, 73).await;
    let revoked = home
        .ask(
            &owner,
            json!({ "type": "revokeAccessClient", "accessClientId": guest.access_client_id }),
        )
        .await;
    assert!(done(&revoked), "{revoked}");

    home.member(None, "guest2@example.com", "member", "pending")
        .await;
    assert_eq!(
        try_pair_signed(&home, 72, &token("guest-2", "guest2@example.com"))
            .await
            .err(),
        refused("tombstoned_access_client")
    );
    assert_eq!(
        try_pair_signed(&home, 72, "not.a.jwt").await.err(),
        refused("tombstoned_access_client")
    );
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

    let started = start(&home).await;
    let impostor = SigningKey::from_bytes(&[99u8; 32]);
    assert_eq!(
        send(&home, &seal(&started, &impostor, &keys, &guest_token))
            .await
            .err(),
        refused("invalid_pair_proof")
    );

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
        send(&home, &reused).await.err(),
        refused("invalid_pair_request")
    );
    let for_earlier = seal(&earlier, &signing, &keys, &guest_token);
    let other = start(&home).await;
    let mut moved = for_earlier.clone();
    moved.run_id = other.run_id.clone();
    assert_eq!(
        send(&home, &moved).await.err(),
        refused("invalid_pair_request")
    );

    assert!(send(&home, &for_earlier).await.is_ok());
    assert_eq!(
        send(&home, &for_earlier).await.err(),
        refused("pairing_run_not_found")
    );
    let cpace = home
        .handshake(json!({ "type": "startPairing", "secret": "recoveryKey" }))
        .await;
    let cpace_run = cpace["runId"].as_str().unwrap();
    let (signing, keys) = new_keys(76);
    let mut sealed = seal(&start(&home).await, &signing, &keys, &guest_token);
    sealed.run_id = cpace_run.to_string();
    assert_eq!(
        send(&home, &sealed).await.err(),
        refused("pairing_run_not_found")
    );
    sealed.run_id = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        send(&home, &sealed).await.err(),
        refused("pairing_run_not_found")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unclaimed_home_pairs_no_one_outside_its_claim_window() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    assert_eq!(
        try_pair_signed(&home, 77, &token("owner-1", "owner@example.com"))
            .await
            .err(),
        refused("claim_window_closed")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_pairs_on_account_authority_without_an_approval() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = home
        .member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;

    for seed in [79, 80] {
        let browser = try_pair_signed(&home, seed, &token("owner-1", "owner@example.com"))
            .await
            .unwrap();
        assert_eq!(browser.membership_id, owner.to_string());
        let grant =
            verify_grant(&browser.grant, CONTROLLER_ID, &browser.pinned.signing_key).unwrap();
        assert_eq!(grant.access_client_id, browser.access_client_id);
        assert_eq!(
            home.ask(&browser, json!({ "type": "getSession" })).await,
            json!({ "type": "session", "role": "owner", "features": ["automations"] })
        );

        let records = home.audit_records().await;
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
async fn a_member_pairs_on_a_local_link_on_account_authority_without_an_approval() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;

    for seed in [81, 82] {
        let browser = try_pair_signed(&home, seed, &token("member-1", "member@example.com"))
            .await
            .unwrap();
        assert_eq!(browser.membership_id, member.to_string());
        let grant =
            verify_grant(&browser.grant, CONTROLLER_ID, &browser.pinned.signing_key).unwrap();
        assert_eq!(grant.access_client_id, browser.access_client_id);
        assert_eq!(
            home.ask(&browser, json!({ "type": "getSession" })).await["role"],
            "member"
        );

        let records = home.audit_records().await;
        let paired = records
            .iter()
            .find(|record| {
                record["kind"] == "access_client_paired"
                    && record["detail"]["accessClientId"] == browser.access_client_id
            })
            .expect("a pairing record");
        assert_eq!(paired["actorUserId"], "member-1");
        assert_eq!(paired["detail"]["method"], "member");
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
        refused("account_proof_unavailable")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_refused_bind_leaves_the_invitation_pending() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let (home, invited) = home_with_invitation().await;
    owner(&home, 80).await;

    assert_eq!(
        try_pair_signed(&home, 80, &token("guest-1", "guest@example.com"))
            .await
            .err(),
        refused("access_client_keys_in_use")
    );
    let invitation = nemu_home::pairing::members::get_member(&home.state.db, invited)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(invitation.status, "pending");
    assert_eq!(invitation.user_id, None);
    owner(&home, 81).await;
    assert!(!home.audit_records().await.iter().any(|record| {
        record["detail"]["action"] == "accept_invitation"
            && record["detail"]["memberId"] == invited.to_string()
    }));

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

    delete_member(db, CONTROLLER_ID, invited, None)
        .await
        .unwrap();
    assert!(
        activate_member(db, invited, "guest-1", None, None)
            .await
            .is_err()
    );
    assert!(get_member(db, invited).await.unwrap().is_none());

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
