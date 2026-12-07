
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents};
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::relay_crypto::wire::b64url_decode;

pub const PAIRING_AUDIENCE: &str = "nemu-pairing";
const CLOCK_LEEWAY_SECS: u64 = 30;
const UNKNOWN_KID_REFETCH_INTERVAL: Duration = Duration::from_secs(30);
const MAX_TOKEN_LEN: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountIdentity {
    pub subject: String,
    pub email: String,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum AccountProofRefusal {
    #[error("malformed")]
    Malformed,
    #[error("unsupported_algorithm")]
    UnsupportedAlgorithm,
    #[error("unknown_key")]
    UnknownKey,
    #[error("bad_signature")]
    BadSignature,
    #[error("wrong_issuer")]
    WrongIssuer,
    #[error("wrong_audience")]
    WrongAudience,
    #[error("expired")]
    Expired,
    #[error("not_yet_valid")]
    NotYetValid,
    #[error("missing_subject")]
    MissingSubject,
    #[error("missing_email")]
    MissingEmail,
    #[error("email_unverified")]
    EmailUnverified,
    #[error("jwks_unavailable")]
    JwksUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Jwk {
    pub kid: String,
    pub(crate) n: Vec<u8>,
    pub(crate) e: Vec<u8>,
}

#[derive(Deserialize)]
struct JwksDocument {
    keys: Vec<JwkDocument>,
}

#[derive(Deserialize)]
struct JwkDocument {
    kty: String,
    kid: Option<String>,
    alg: Option<String>,
    #[serde(rename = "use")]
    use_: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

pub fn parse_jwks(json: &[u8]) -> Result<Vec<Jwk>, String> {
    let document: JwksDocument =
        serde_json::from_slice(json).map_err(|e| format!("JWKS is not valid JSON: {e}"))?;
    Ok(document
        .keys
        .into_iter()
        .filter(|key| key.kty == "RSA")
        .filter(|key| key.alg.as_deref().is_none_or(|alg| alg == "RS256"))
        .filter(|key| key.use_.as_deref().is_none_or(|use_| use_ == "sig"))
        .filter_map(|key| {
            Some(Jwk {
                kid: key.kid?,
                n: b64url_decode(&key.n?)?,
                e: b64url_decode(&key.e?)?,
            })
        })
        .collect())
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

pub trait JwksSource: Send + Sync {
    fn fetch(&self) -> BoxFuture<'_, Vec<Jwk>>;
}

pub(crate) struct HttpJwks {
    client: reqwest::Client,
    url: String,
}

impl HttpJwks {
    pub(crate) fn new(issuer: &str) -> Result<Self, String> {
        let url = reqwest::Url::parse(issuer)
            .map_err(|_| "Clerk issuer must be a valid https URL".to_string())?;
        if url.scheme() != "https" || url.host_str().is_none_or(str::is_empty) {
            return Err("Clerk issuer must be a valid https URL".to_string());
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("JWKS client: {e}"))?;
        Ok(Self {
            client,
            url: format!("{}/.well-known/jwks.json", normalize_issuer(issuer)),
        })
    }
}

impl JwksSource for HttpJwks {
    fn fetch(&self) -> BoxFuture<'_, Vec<Jwk>> {
        Box::pin(async move {
            let response = self
                .client
                .get(&self.url)
                .send()
                .await
                .map_err(|e| format!("JWKS request failed: {e}"))?;
            if !response.status().is_success() {
                return Err(format!("JWKS request failed ({})", response.status()));
            }
            let body = response
                .bytes()
                .await
                .map_err(|e| format!("JWKS body: {e}"))?;
            parse_jwks(&body)
        })
    }
}

#[cfg(any(test, feature = "test-support"))]
#[derive(Default)]
pub struct StaticJwks {
    keys: std::sync::Mutex<Vec<Jwk>>,
    fetches: std::sync::atomic::AtomicUsize,
}

#[cfg(any(test, feature = "test-support"))]
impl StaticJwks {
    pub fn new(keys: Vec<Jwk>) -> Self {
        Self {
            keys: std::sync::Mutex::new(keys),
            fetches: Default::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn set(&self, keys: Vec<Jwk>) {
        *self.keys.lock().expect("jwks lock") = keys;
    }

    #[cfg(test)]
    pub(crate) fn fetches(&self) -> usize {
        self.fetches.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg(any(test, feature = "test-support"))]
impl JwksSource for StaticJwks {
    fn fetch(&self) -> BoxFuture<'_, Vec<Jwk>> {
        self.fetches
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let keys = self.keys.lock().expect("jwks lock").clone();
        Box::pin(async move { Ok(keys) })
    }
}

#[derive(Clone)]
pub struct AccountProofConfig {
    pub issuer: String,
    pub jwks: Arc<dyn JwksSource>,
}

impl AccountProofConfig {
    pub fn clerk(issuer: &str) -> Result<Self, String> {
        Ok(Self {
            issuer: normalize_issuer(issuer),
            jwks: Arc::new(HttpJwks::new(issuer)?),
        })
    }
}

#[derive(Default)]
struct JwksCache {
    keys: HashMap<String, Jwk>,
    fetched_at: Option<Instant>,
}

pub struct AccountVerifier {
    issuer: String,
    jwks: Arc<dyn JwksSource>,
    cache: Mutex<JwksCache>,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    One(String),
    Many(Vec<String>),
}

impl Audience {
    fn contains(&self, wanted: &str) -> bool {
        match self {
            Audience::One(aud) => aud == wanted,
            Audience::Many(auds) => auds.iter().any(|aud| aud == wanted),
        }
    }
}

#[derive(Deserialize)]
struct Claims {
    iss: Option<String>,
    aud: Option<Audience>,
    exp: Option<u64>,
    nbf: Option<u64>,
    sub: Option<String>,
    email: Option<String>,
    email_verified: Option<bool>,
    name: Option<String>,
}

impl AccountVerifier {
    pub fn new(config: AccountProofConfig) -> Self {
        Self {
            issuer: normalize_issuer(&config.issuer),
            jwks: config.jwks,
            cache: Mutex::default(),
        }
    }

    pub(crate) async fn verify(&self, token: &str) -> Result<AccountIdentity, AccountProofRefusal> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.verify_at(token, now).await
    }

    pub(crate) async fn verify_at(
        &self,
        token: &str,
        now: u64,
    ) -> Result<AccountIdentity, AccountProofRefusal> {
        use AccountProofRefusal as R;
        if token.len() > MAX_TOKEN_LEN {
            return Err(R::Malformed);
        }
        let mut parts = token.split('.');
        let (Some(header_b64), Some(payload_b64), Some(signature_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(R::Malformed);
        };
        let header: Header = b64url_decode(header_b64)
            .and_then(|json| serde_json::from_slice(&json).ok())
            .ok_or(R::Malformed)?;
        if header.alg != "RS256" {
            return Err(R::UnsupportedAlgorithm);
        }
        let kid = header.kid.ok_or(R::Malformed)?;
        let signature = b64url_decode(signature_b64).ok_or(R::Malformed)?;

        let key = self.key(&kid).await?;
        let signing_input = &token[..header_b64.len() + 1 + payload_b64.len()];
        RsaPublicKeyComponents {
            n: &key.n,
            e: &key.e,
        }
        .verify(
            &RSA_PKCS1_2048_8192_SHA256,
            signing_input.as_bytes(),
            &signature,
        )
        .map_err(|_| R::BadSignature)?;

        let claims: Claims = b64url_decode(payload_b64)
            .and_then(|json| serde_json::from_slice(&json).ok())
            .ok_or(R::Malformed)?;
        if claims.iss.as_deref().map(normalize_issuer).as_deref() != Some(self.issuer.as_str()) {
            return Err(R::WrongIssuer);
        }
        if !claims
            .aud
            .as_ref()
            .is_some_and(|aud| aud.contains(PAIRING_AUDIENCE))
        {
            return Err(R::WrongAudience);
        }
        let exp = claims.exp.ok_or(R::Malformed)?;
        if now >= exp.saturating_add(CLOCK_LEEWAY_SECS) {
            return Err(R::Expired);
        }
        if claims
            .nbf
            .is_some_and(|nbf| now.saturating_add(CLOCK_LEEWAY_SECS) < nbf)
        {
            return Err(R::NotYetValid);
        }
        let subject = claims
            .sub
            .filter(|sub| !sub.trim().is_empty())
            .ok_or(R::MissingSubject)?;
        let email = claims
            .email
            .map(|email| email.trim().to_string())
            .filter(|email| !email.is_empty())
            .ok_or(R::MissingEmail)?;
        if claims.email_verified == Some(false) {
            return Err(R::EmailUnverified);
        }
        let display_name = claims
            .name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty());
        Ok(AccountIdentity {
            subject,
            email,
            display_name,
        })
    }

    async fn key(&self, kid: &str) -> Result<Jwk, AccountProofRefusal> {
        let mut cache = self.cache.lock().await;
        if let Some(key) = cache.keys.get(kid) {
            return Ok(key.clone());
        }
        let may_refetch = cache
            .fetched_at
            .is_none_or(|at| at.elapsed() >= UNKNOWN_KID_REFETCH_INTERVAL);
        if !may_refetch {
            return Err(AccountProofRefusal::UnknownKey);
        }
        let keys = self.jwks.fetch().await.map_err(|error| {
            tracing::warn!(%error, "could not fetch Clerk JWKS");
            AccountProofRefusal::JwksUnavailable
        })?;
        cache.fetched_at = Some(Instant::now());
        cache.keys = keys.into_iter().map(|key| (key.kid.clone(), key)).collect();
        cache
            .keys
            .get(kid)
            .cloned()
            .ok_or(AccountProofRefusal::UnknownKey)
    }
}

fn normalize_issuer(issuer: &str) -> String {
    issuer.trim().trim_end_matches('/').to_string()
}

#[cfg(test)]
#[path = "account_proof_tests.rs"]
mod tests;
