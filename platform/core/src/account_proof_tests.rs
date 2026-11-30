use std::sync::Arc;

use ring::rand::SystemRandom;
use ring::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
use serde_json::{Value, json};

use super::*;
use crate::relay_crypto::wire::b64url_encode;

const ISSUER: &str = "https://clerk.nemu.test";
const NOW: u64 = 1_790_000_000;
const KEY_A: &[u8] = include_bytes!("../fixtures/clerk-test-rsa-a.der");
const KEY_B: &[u8] = include_bytes!("../fixtures/clerk-test-rsa-b.der");
const JWKS: &[u8] = include_bytes!("../fixtures/clerk-test-jwks.json");

fn jwk(kid: &str) -> Jwk {
    parse_jwks(JWKS)
        .unwrap()
        .into_iter()
        .find(|key| key.kid == kid)
        .unwrap()
}

fn claims() -> Value {
    json!({
        "iss": ISSUER,
        "aud": "convex",
        "sub": "user_2abc",
        "email": "ada@example.com",
        "email_verified": true,
        "name": "Ada Lovelace",
        "iat": NOW - 10,
        "nbf": NOW - 10,
        "exp": NOW + 60,
    })
}

fn sign_with(der: &[u8], header: Value, claims: &Value) -> String {
    let key = RsaKeyPair::from_der(der).unwrap();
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

fn token(claims: &Value) -> String {
    sign_with(
        KEY_A,
        json!({"alg": "RS256", "kid": "test-key-a", "typ": "JWT"}),
        claims,
    )
}

fn verifier_with(jwks: Arc<StaticJwks>) -> AccountVerifier {
    AccountVerifier::new(AccountProofConfig {
        issuer: ISSUER.to_string(),
        audience: CONVEX_AUDIENCE.to_string(),
        jwks,
    })
}

fn verifier() -> AccountVerifier {
    verifier_with(Arc::new(StaticJwks::new(vec![jwk("test-key-a")])))
}

async fn refusal(claims: &Value) -> AccountProofRefusal {
    verifier().verify_at(&token(claims), NOW).await.unwrap_err()
}

#[tokio::test]
async fn a_valid_token_returns_the_account_identity() {
    let identity = verifier().verify_at(&token(&claims()), NOW).await.unwrap();
    assert_eq!(
        identity,
        AccountIdentity {
            subject: "user_2abc".into(),
            email: "ada@example.com".into(),
            display_name: Some("Ada Lovelace".into()),
        }
    );
}

#[tokio::test]
async fn the_display_name_is_optional() {
    let mut claims = claims();
    claims.as_object_mut().unwrap().remove("name");
    let identity = verifier().verify_at(&token(&claims), NOW).await.unwrap();
    assert_eq!(identity.display_name, None);
}

#[tokio::test]
async fn an_audience_array_containing_convex_is_accepted() {
    let mut claims = claims();
    claims["aud"] = json!(["other", "convex"]);
    assert!(verifier().verify_at(&token(&claims), NOW).await.is_ok());
}

#[tokio::test]
async fn an_expired_token_is_refused() {
    let mut claims = claims();
    claims["exp"] = json!(NOW - 31);
    assert_eq!(refusal(&claims).await, AccountProofRefusal::Expired);
}

#[tokio::test]
async fn a_token_without_expiry_is_refused() {
    let mut claims = claims();
    claims.as_object_mut().unwrap().remove("exp");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::Malformed);
}

#[tokio::test]
async fn a_token_not_yet_valid_is_refused() {
    let mut claims = claims();
    claims["nbf"] = json!(NOW + 120);
    assert_eq!(refusal(&claims).await, AccountProofRefusal::NotYetValid);
}

#[tokio::test]
async fn the_wrong_audience_is_refused() {
    let mut claims = claims();
    claims["aud"] = json!("not-convex");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::WrongAudience);
    claims.as_object_mut().unwrap().remove("aud");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::WrongAudience);
}

#[tokio::test]
async fn the_wrong_issuer_is_refused() {
    let mut claims = claims();
    claims["iss"] = json!("https://evil.clerk.test");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::WrongIssuer);
}

#[tokio::test]
async fn a_bad_signature_is_refused() {
    // Signed by key B but naming key A.
    let forged = sign_with(
        KEY_B,
        json!({"alg": "RS256", "kid": "test-key-a"}),
        &claims(),
    );
    let refusal = verifier().verify_at(&forged, NOW).await.unwrap_err();
    assert_eq!(refusal, AccountProofRefusal::BadSignature);
}

#[tokio::test]
async fn a_tampered_payload_is_refused() {
    let token = token(&claims());
    let parts: Vec<&str> = token.split('.').collect();
    let mut tampered = claims();
    tampered["email"] = json!("eve@example.com");
    let forged = format!(
        "{}.{}.{}",
        parts[0],
        b64url_encode(tampered.to_string().as_bytes()),
        parts[2]
    );
    let refusal = verifier().verify_at(&forged, NOW).await.unwrap_err();
    assert_eq!(refusal, AccountProofRefusal::BadSignature);
}

#[tokio::test]
async fn other_algorithms_are_refused() {
    for alg in ["none", "HS256", "ES256"] {
        let forged = sign_with(KEY_A, json!({"alg": alg, "kid": "test-key-a"}), &claims());
        let refusal = verifier().verify_at(&forged, NOW).await.unwrap_err();
        assert_eq!(refusal, AccountProofRefusal::UnsupportedAlgorithm, "{alg}");
    }
}

#[tokio::test]
async fn a_missing_email_is_refused() {
    let mut claims = claims();
    claims.as_object_mut().unwrap().remove("email");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::MissingEmail);
    claims["email"] = json!("  ");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::MissingEmail);
}

#[tokio::test]
async fn an_unverified_email_is_refused() {
    let mut claims = claims();
    claims["email_verified"] = json!(false);
    assert_eq!(refusal(&claims).await, AccountProofRefusal::EmailUnverified);
}

#[tokio::test]
async fn a_missing_subject_is_refused() {
    let mut claims = claims();
    claims.as_object_mut().unwrap().remove("sub");
    assert_eq!(refusal(&claims).await, AccountProofRefusal::MissingSubject);
}

#[tokio::test]
async fn malformed_tokens_are_refused() {
    for bad in ["", "a.b", "a.b.c.d", "!!.!!.!!"] {
        let refusal = verifier().verify_at(bad, NOW).await.unwrap_err();
        assert_eq!(refusal, AccountProofRefusal::Malformed, "{bad:?}");
    }
}

#[tokio::test]
async fn the_jwks_is_cached() {
    let jwks = Arc::new(StaticJwks::new(vec![jwk("test-key-a")]));
    let verifier = verifier_with(jwks.clone());
    for _ in 0..3 {
        verifier.verify_at(&token(&claims()), NOW).await.unwrap();
    }
    assert_eq!(jwks.fetches(), 1);
}

#[tokio::test]
async fn an_unknown_kid_refreshes_the_jwks() {
    let jwks = Arc::new(StaticJwks::new(vec![jwk("test-key-a")]));
    let verifier = verifier_with(jwks.clone());
    verifier.verify_at(&token(&claims()), NOW).await.unwrap();

    // Clerk rotates to key B.
    jwks.set(vec![jwk("test-key-b")]);
    verifier.cache.lock().await.fetched_at =
        Some(std::time::Instant::now() - UNKNOWN_KID_REFETCH_INTERVAL);
    let rotated = sign_with(
        KEY_B,
        json!({"alg": "RS256", "kid": "test-key-b"}),
        &claims(),
    );
    verifier.verify_at(&rotated, NOW).await.unwrap();
    assert_eq!(jwks.fetches(), 2);
}

#[tokio::test]
async fn unknown_kids_refetch_at_most_once_per_interval() {
    let jwks = Arc::new(StaticJwks::new(vec![jwk("test-key-a")]));
    let verifier = verifier_with(jwks.clone());
    verifier.verify_at(&token(&claims()), NOW).await.unwrap();

    let unknown = sign_with(KEY_A, json!({"alg": "RS256", "kid": "made-up"}), &claims());
    for _ in 0..3 {
        let refusal = verifier.verify_at(&unknown, NOW).await.unwrap_err();
        assert_eq!(refusal, AccountProofRefusal::UnknownKey);
    }
    assert_eq!(jwks.fetches(), 1);
}

#[tokio::test]
async fn an_unreachable_jwks_is_refused_and_retried() {
    struct Down;
    impl JwksSource for Down {
        fn fetch(&self) -> BoxFuture<'_, Vec<Jwk>> {
            Box::pin(async { Err("offline".to_string()) })
        }
    }
    let verifier = AccountVerifier::new(AccountProofConfig {
        issuer: ISSUER.to_string(),
        audience: CONVEX_AUDIENCE.to_string(),
        jwks: Arc::new(Down),
    });
    let refusal = verifier
        .verify_at(&token(&claims()), NOW)
        .await
        .unwrap_err();
    assert_eq!(refusal, AccountProofRefusal::JwksUnavailable);
    assert!(verifier.cache.lock().await.fetched_at.is_none());
}

#[test]
fn parse_jwks_keeps_only_rs256_signing_keys() {
    let keys = parse_jwks(
        json!({"keys": [
            {"kty": "RSA", "kid": "ok", "n": "AQAB", "e": "AQAB"},
            {"kty": "RSA", "kid": "enc", "use": "enc", "n": "AQAB", "e": "AQAB"},
            {"kty": "RSA", "kid": "ps", "alg": "PS256", "n": "AQAB", "e": "AQAB"},
            {"kty": "EC", "kid": "ec", "crv": "P-256", "x": "AQAB", "y": "AQAB"},
            {"kty": "RSA", "n": "AQAB", "e": "AQAB"},
        ]})
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    assert_eq!(
        keys.iter().map(|k| k.kid.as_str()).collect::<Vec<_>>(),
        ["ok"]
    );
}

#[test]
fn the_clerk_config_requires_https() {
    assert!(AccountProofConfig::clerk("http://clerk.nemu.test").is_err());
    assert!(AccountProofConfig::clerk("not a url").is_err());
    let config = AccountProofConfig::clerk("https://clerk.nemu.test/").unwrap();
    assert_eq!(config.issuer, ISSUER);
    assert_eq!(config.audience, "convex");
}
