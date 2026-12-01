//! Core's identity with Convex (ADR-0009, NEM-134).
//!
//! The Controller proves who it is only when it registers and when it gets a
//! Controller session: it asks Convex for a fresh nonce and signs it with its
//! Ed25519 Controller identity key ([`nemu_home::relay_crypto::controller_auth`]).
//! The Controller ID is derived from that key (ADR-0041), and Convex refuses
//! any other key for it. Every other Convex endpoint Core
//! calls (Relay, projections, TLS) takes the Controller session, a
//! short-lived JWT, as a bearer token. [`ControllerSessions`] keeps one and
//! renews it before it expires.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tokio::sync::Mutex;
use tracing::{info, warn};

use nemu_home::DbPool;
use nemu_home::identity::ControllerIdentity;
use nemu_home::relay_crypto::controller_auth::{self, Registration, SessionChallenge};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_encode};
use nemu_home::system::SystemMonitor;

/// A Controller session this close to expiry is renewed before use.
const RENEW_BEFORE_MS: i64 = 5 * 60 * 1000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControllerSession {
    pub token: String,
    /// Unix milliseconds.
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterBody {
    pub controller_id: String,
    pub public_key: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lan_ip: Option<String>,
    pub nonce: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBody {
    pub controller_id: String,
    pub nonce: String,
    pub signature: String,
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Convex's challenge, registration and session endpoints.
pub trait ConvexAuthTransport: Send + Sync {
    /// A fresh nonce for this Controller, base64url.
    fn challenge<'a>(&'a self, controller_id: &'a str) -> BoxFuture<'a, String>;
    fn register<'a>(&'a self, body: &'a RegisterBody) -> BoxFuture<'a, ControllerSession>;
    fn session<'a>(&'a self, body: &'a SessionBody) -> BoxFuture<'a, ControllerSession>;
}

/// Accept only a non-empty `https` URL; trim a trailing slash when valid.
fn normalize_https_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;
    if host.is_empty() {
        return None;
    }
    Some(trimmed.trim_end_matches('/').to_string())
}

/// Derive the Convex WebSocket (`.convex.cloud`) URL from the HTTP site URL,
/// unless `NEMU_CONVEX_URL` is a valid https URL.
pub fn convex_cloud_url(site_url: &str, override_url: Option<&str>) -> String {
    if let Some(url) = override_url {
        if let Some(normalized) = normalize_https_url(url) {
            return normalized;
        }
        if !url.trim().is_empty() {
            warn!("NEMU_CONVEX_URL must be a non-empty https URL; ignoring override");
        }
    }
    site_url
        .trim_end_matches('/')
        .replace(".convex.site", ".convex.cloud")
}

/// The Convex HTTP actions, over the site URL.
pub struct HttpTransport {
    client: reqwest::Client,
    site_url: String,
}

impl HttpTransport {
    pub fn new(site_url: &str) -> Result<Self, String> {
        let site_url = normalize_https_url(site_url)
            .ok_or_else(|| "Convex site URL must be a valid https URL".to_string())?;
        Ok(Self {
            client: reqwest::Client::new(),
            site_url,
        })
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<T, String> {
        let response = self
            .client
            .post(format!("{}{path}", self.site_url))
            .json(body)
            .send()
            .await
            .map_err(|e| format!("{path} request failed: {e}"))?;
        let status = response.status();
        if !status.is_success() {
            // Convex refuses with a bare code; nothing it echoes is secret.
            let code = response
                .json::<JsonValue>()
                .await
                .ok()
                .and_then(|body| {
                    body.get("error")
                        .and_then(JsonValue::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            return Err(format!("{path} failed ({status}) {code}"));
        }
        response
            .json()
            .await
            .map_err(|e| format!("{path} decode failed: {e}"))
    }
}

#[derive(Deserialize)]
struct ChallengeReply {
    nonce: String,
}

impl ConvexAuthTransport for HttpTransport {
    fn challenge<'a>(&'a self, controller_id: &'a str) -> BoxFuture<'a, String> {
        Box::pin(async move {
            let reply: ChallengeReply = self
                .post(
                    "/controllers/challenge",
                    &serde_json::json!({ "controllerId": controller_id }),
                )
                .await?;
            Ok(reply.nonce)
        })
    }

    fn register<'a>(&'a self, body: &'a RegisterBody) -> BoxFuture<'a, ControllerSession> {
        Box::pin(self.post("/controllers/register", body))
    }

    fn session<'a>(&'a self, body: &'a SessionBody) -> BoxFuture<'a, ControllerSession> {
        Box::pin(self.post("/controllers/session", body))
    }
}

/// Registers the Controller with Convex and keeps a Controller session.
pub struct ControllerSessions {
    transport: Box<dyn ConvexAuthTransport>,
    identity: Arc<ControllerIdentity>,
    lan_ip: Option<String>,
    current: Mutex<Option<ControllerSession>>,
    /// Convex has accepted a registration from this process.
    accepted: AtomicBool,
    /// Hears of every successful Convex call, the passive Convex link signal.
    system: Arc<SystemMonitor>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn decode_nonce(nonce: &str) -> Result<Vec<u8>, String> {
    b64url_decode(nonce)
        .filter(|bytes| bytes.len() == controller_auth::NONCE_LEN)
        .ok_or_else(|| "Convex sent an unreadable challenge".to_string())
}

impl ControllerSessions {
    pub fn new(
        transport: Box<dyn ConvexAuthTransport>,
        identity: Arc<ControllerIdentity>,
        lan_ip: Option<String>,
        system: Arc<SystemMonitor>,
    ) -> Self {
        Self {
            transport,
            identity,
            lan_ip,
            current: Mutex::new(None),
            accepted: AtomicBool::new(false),
            system,
        }
    }

    pub fn http(
        site_url: &str,
        identity: Arc<ControllerIdentity>,
        lan_ip: Option<String>,
        system: Arc<SystemMonitor>,
    ) -> Result<Self, String> {
        Ok(Self::new(
            Box::new(HttpTransport::new(site_url)?),
            identity,
            lan_ip,
            system,
        ))
    }

    /// Registers (or re-registers) this Controller and records it in the
    /// Home. The first registration of this Controller ID opens the Claim
    /// window of a Home with no Members (ADR-0041).
    pub async fn register(&self, db: &DbPool) -> Result<(), String> {
        self.register_with_convex().await?;
        self.record_accepted(db).await.map(|_| ())
    }

    /// Records in the Home a registration Convex has accepted, so a
    /// recording that failed can be retried without registering again.
    /// `false` while Convex has accepted none.
    pub async fn record_accepted(&self, db: &DbPool) -> Result<bool, String> {
        if !self.accepted.load(Ordering::Acquire) {
            return Ok(false);
        }
        if let Some(expires_at) = nemu_home::pairing::claim::record_registration(
            db,
            &self.identity.controller_id,
            chrono::Utc::now(),
        )
        .await?
        {
            info!(
                %expires_at,
                "Claim window open: the first Account to pair on the LAN becomes the Owner"
            );
        }
        Ok(true)
    }

    /// Signs a fresh nonce with the identity key, registers with Convex,
    /// and keeps the Controller session Convex returns.
    async fn register_with_convex(&self) -> Result<(), String> {
        let identity = &self.identity;
        let nonce_text = self.transport.challenge(&identity.controller_id).await?;
        let nonce = decode_nonce(&nonce_text)?;
        let public_key = identity.keypair.signing_key.verifying_key().to_bytes();
        let lan_ip = self.lan_ip.as_deref().unwrap_or("");
        let signature = controller_auth::sign_registration(
            &identity.keypair.signing_key,
            &Registration {
                controller_id: &identity.controller_id,
                public_key: &public_key,
                name: &identity.name,
                lan_ip,
                nonce: &nonce,
            },
        );
        let session = self
            .transport
            .register(&RegisterBody {
                controller_id: identity.controller_id.clone(),
                public_key: identity.keypair.public_key_b64.clone(),
                name: identity.name.clone(),
                lan_ip: self.lan_ip.clone(),
                nonce: nonce_text,
                signature: b64url_encode(&signature),
            })
            .await?;
        info!(controller_id = %identity.controller_id, "registered controller with Convex");
        self.system.record_convex_success();
        *self.current.lock().await = Some(session);
        self.accepted.store(true, Ordering::Release);
        Ok(())
    }

    /// A Controller session that is good for a while yet, renewing it by a
    /// signed challenge when it is missing or close to expiry.
    pub async fn token(&self) -> Result<String, String> {
        let mut current = self.current.lock().await;
        if let Some(session) = current.as_ref()
            && session.expires_at - RENEW_BEFORE_MS > now_ms()
        {
            return Ok(session.token.clone());
        }
        let session = self.new_session().await?;
        self.system.record_convex_success();
        let token = session.token.clone();
        *current = Some(session);
        Ok(token)
    }

    /// Drops the held session, after Convex refused it.
    pub async fn invalidate(&self) {
        *self.current.lock().await = None;
    }

    async fn new_session(&self) -> Result<ControllerSession, String> {
        let identity = &self.identity;
        let nonce_text = self.transport.challenge(&identity.controller_id).await?;
        let nonce = decode_nonce(&nonce_text)?;
        let signature = controller_auth::sign_session(
            &identity.keypair.signing_key,
            &SessionChallenge {
                controller_id: &identity.controller_id,
                nonce: &nonce,
            },
        );
        self.transport
            .session(&SessionBody {
                controller_id: identity.controller_id.clone(),
                nonce: nonce_text,
                signature: b64url_encode(&signature),
            })
            .await
    }

    /// POSTs `body` to a Convex endpoint with the Controller session. A 401
    /// drops the session, so the next call signs a new challenge.
    pub async fn post(
        &self,
        client: &reqwest::Client,
        url: &str,
        body: &impl Serialize,
    ) -> Result<reqwest::Response, String> {
        let token = self.token().await?;
        let response = client
            .post(url)
            .bearer_auth(token)
            .json(body)
            .send()
            .await
            .map_err(|e| format!("request failed: {e}"))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.invalidate().await;
        } else if response.status().is_success() {
            self.system.record_convex_success();
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    use super::*;
    use nemu_home::crypto::{ControllerEncryptionKey, ControllerKeypair, derive_controller_id};
    use nemu_home::identity::is_registered;
    use nemu_home::pairing::claim;
    use nemu_home::test_support::{
        FakeHost, HOME_TABLES, clear_memberships, test_pool, unreachable_pool,
    };

    /// Convex's side of the challenge, as `controllers.ts` does it: single-use
    /// nonces bound to a Controller ID, an ID that must derive from the
    /// registering key (ADR-0041), and strict signatures.
    #[derive(Default)]
    struct FakeConvex {
        state: StdMutex<FakeState>,
    }

    #[derive(Default)]
    struct FakeState {
        nonces: HashMap<String, String>,
        keys: HashMap<String, [u8; 32]>,
        issued: u32,
        sessions: u32,
        session_ttl_ms: i64,
        last_lan_ip: Option<String>,
    }

    impl FakeConvex {
        fn with_ttl(ttl_ms: i64) -> Arc<Self> {
            let fake = Self::default();
            fake.state.lock().unwrap().session_ttl_ms = ttl_ms;
            Arc::new(fake)
        }

        fn spend(&self, controller_id: &str, nonce: &str) -> Result<Vec<u8>, String> {
            let mut state = self.state.lock().unwrap();
            match state.nonces.remove(nonce) {
                Some(owner) if owner == controller_id => {
                    Ok(b64url_decode(nonce).expect("fake nonces decode"))
                }
                _ => Err("bad_challenge".to_string()),
            }
        }

        fn mint(&self, controller_id: &str) -> ControllerSession {
            let mut state = self.state.lock().unwrap();
            state.sessions += 1;
            ControllerSession {
                token: format!("{controller_id}/{}", state.sessions),
                expires_at: now_ms() + state.session_ttl_ms,
            }
        }
    }

    struct Shared(Arc<FakeConvex>);

    impl ConvexAuthTransport for Shared {
        fn challenge<'a>(&'a self, controller_id: &'a str) -> BoxFuture<'a, String> {
            Box::pin(async move {
                let mut state = self.0.state.lock().unwrap();
                state.issued += 1;
                let nonce = b64url_encode(&[state.issued as u8; 32]);
                state
                    .nonces
                    .insert(nonce.clone(), controller_id.to_string());
                Ok(nonce)
            })
        }

        fn register<'a>(&'a self, body: &'a RegisterBody) -> BoxFuture<'a, ControllerSession> {
            Box::pin(async move {
                let nonce = self.0.spend(&body.controller_id, &body.nonce)?;
                let key: [u8; 32] = STANDARD
                    .decode(&body.public_key)
                    .ok()
                    .and_then(|bytes| bytes.try_into().ok())
                    .ok_or("malformed")?;
                let message = controller_auth::registration_message(&Registration {
                    controller_id: &body.controller_id,
                    public_key: &key,
                    name: &body.name,
                    lan_ip: body.lan_ip.as_deref().unwrap_or(""),
                    nonce: &nonce,
                });
                let signature = b64url_decode(&body.signature).unwrap_or_default();
                if !controller_auth::verify(&key, &message, &signature) {
                    return Err("bad_signature".to_string());
                }
                if derive_controller_id(&key) != body.controller_id {
                    return Err("controller_id_mismatch".to_string());
                }
                {
                    let mut state = self.0.state.lock().unwrap();
                    state.keys.insert(body.controller_id.clone(), key);
                    state.last_lan_ip = body.lan_ip.clone();
                }
                Ok(self.0.mint(&body.controller_id))
            })
        }

        fn session<'a>(&'a self, body: &'a SessionBody) -> BoxFuture<'a, ControllerSession> {
            Box::pin(async move {
                let nonce = self.0.spend(&body.controller_id, &body.nonce)?;
                let key = *self
                    .0
                    .state
                    .lock()
                    .unwrap()
                    .keys
                    .get(&body.controller_id)
                    .ok_or("unknown_controller")?;
                let message = controller_auth::session_message(&SessionChallenge {
                    controller_id: &body.controller_id,
                    nonce: &nonce,
                });
                let signature = b64url_decode(&body.signature).unwrap_or_default();
                if !controller_auth::verify(&key, &message, &signature) {
                    return Err("bad_signature".to_string());
                }
                Ok(self.0.mint(&body.controller_id))
            })
        }
    }

    fn id_of(keypair: &ControllerKeypair) -> String {
        derive_controller_id(&keypair.signing_key.verifying_key().to_bytes())
    }

    fn identity(controller_id: String, keypair: ControllerKeypair) -> Arc<ControllerIdentity> {
        Arc::new(ControllerIdentity {
            controller_id,
            name: "Home".to_string(),
            keypair,
            encryption_key: ControllerEncryptionKey::generate(),
        })
    }

    fn sessions(fake: &Arc<FakeConvex>, keypair: ControllerKeypair) -> ControllerSessions {
        sessions_as(fake, id_of(&keypair), keypair)
    }

    fn sessions_as(
        fake: &Arc<FakeConvex>,
        controller_id: String,
        keypair: ControllerKeypair,
    ) -> ControllerSessions {
        ControllerSessions::new(
            Box::new(Shared(fake.clone())),
            identity(controller_id, keypair),
            Some("192.168.1.20".to_string()),
            Arc::new(SystemMonitor::new(
                Arc::new(FakeHost::default()),
                nemu_home::test_support::test_file("health-trend.journal"),
            )),
        )
    }

    #[tokio::test]
    async fn registering_signs_a_fresh_challenge_and_keeps_the_session() {
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let keypair = ControllerKeypair::generate();
        let core = sessions(&fake, keypair.clone());

        core.register_with_convex().await.unwrap();

        assert_eq!(
            core.token().await.unwrap(),
            format!("{}/1", id_of(&keypair))
        );
        let state = fake.state.lock().unwrap();
        assert_eq!(state.issued, 1, "the registration session is reused");
        assert_eq!(state.last_lan_ip.as_deref(), Some("192.168.1.20"));
    }

    #[tokio::test]
    async fn a_session_is_signed_for_when_missing_and_reused_until_near_expiry() {
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let keypair = ControllerKeypair::generate();
        sessions(&fake, keypair.clone())
            .register_with_convex()
            .await
            .unwrap();
        let core = sessions(&fake, keypair);

        let first = core.token().await.unwrap();
        let again = core.token().await.unwrap();

        assert_eq!(first, again);
        assert_eq!(fake.state.lock().unwrap().sessions, 2);
    }

    #[tokio::test]
    async fn a_session_close_to_expiry_is_renewed() {
        let fake = FakeConvex::with_ttl(RENEW_BEFORE_MS - 1);
        let keypair = ControllerKeypair::generate();
        let core = sessions(&fake, keypair.clone());
        core.register_with_convex().await.unwrap();

        let renewed = core.token().await.unwrap();

        assert_eq!(renewed, format!("{}/2", id_of(&keypair)));
    }

    #[tokio::test]
    async fn an_invalidated_session_is_replaced_by_a_new_signed_challenge() {
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let keypair = ControllerKeypair::generate();
        let core = sessions(&fake, keypair.clone());
        core.register_with_convex().await.unwrap();

        core.invalidate().await;

        assert_eq!(
            core.token().await.unwrap(),
            format!("{}/2", id_of(&keypair))
        );
    }

    #[tokio::test]
    async fn a_key_the_controller_id_is_not_derived_from_cannot_register_it() {
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let owner = ControllerKeypair::generate();
        let impostor = sessions_as(&fake, id_of(&owner), ControllerKeypair::generate());

        assert_eq!(
            impostor.register_with_convex().await.unwrap_err(),
            "controller_id_mismatch"
        );
        assert_eq!(impostor.token().await.unwrap_err(), "unknown_controller");
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_first_registration_records_the_controller_and_opens_its_claim_window() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let keypair = ControllerKeypair::generate();
        let core = sessions(&FakeConvex::with_ttl(60 * 60 * 1000), keypair.clone());
        assert!(!is_registered(&pool, &id_of(&keypair)).await.unwrap());

        core.register(&pool).await.unwrap();

        assert!(is_registered(&pool, &id_of(&keypair)).await.unwrap());
        assert!(
            claim::is_claimable(&pool, chrono::Utc::now())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_registration_convex_accepted_but_core_failed_to_record_is_recorded_on_retry() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let unreachable = unreachable_pool();
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let keypair = ControllerKeypair::generate();
        let core = sessions(&fake, keypair.clone());
        assert!(core.register(&unreachable).await.is_err());

        assert!(core.record_accepted(&pool).await.unwrap());

        assert!(is_registered(&pool, &id_of(&keypair)).await.unwrap());
        assert!(
            claim::is_claimable(&pool, chrono::Utc::now())
                .await
                .unwrap()
        );
        assert_eq!(
            fake.state.lock().unwrap().issued,
            1,
            "recording needs no second registration"
        );
    }

    #[tokio::test]
    async fn nothing_is_recorded_before_convex_accepts_a_registration() {
        let core = sessions(
            &FakeConvex::with_ttl(60 * 60 * 1000),
            ControllerKeypair::generate(),
        );
        let unreachable = unreachable_pool();

        assert!(!core.record_accepted(&unreachable).await.unwrap());
    }

    #[test]
    fn normalize_https_url_accepts_https_and_trims_slash() {
        assert_eq!(
            normalize_https_url(" https://happy-animal-123.convex.cloud/ "),
            Some("https://happy-animal-123.convex.cloud".to_string())
        );
        assert_eq!(
            normalize_https_url("https://happy-animal-123.convex.site"),
            Some("https://happy-animal-123.convex.site".to_string())
        );
    }

    #[test]
    fn normalize_https_url_rejects_non_https_and_malformed() {
        assert_eq!(normalize_https_url(""), None);
        assert_eq!(normalize_https_url("   "), None);
        assert_eq!(normalize_https_url("http://evil.example/convex"), None);
        assert_eq!(
            normalize_https_url("wss://happy-animal-123.convex.cloud"),
            None
        );
        assert_eq!(normalize_https_url("file:///etc/passwd"), None);
        assert_eq!(normalize_https_url("not-a-url"), None);
        assert_eq!(normalize_https_url("https://"), None);
    }
}
