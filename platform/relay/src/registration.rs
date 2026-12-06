//! Core's identity with Convex (ADR-0009, NEM-134).
//!
//! The Controller proves who it is only when it registers and when it gets a
//! Controller session: it asks Convex for a fresh nonce and signs it with its
//! Ed25519 Controller identity key ([`nemu_home::relay_crypto::controller_auth`]).
//! The Controller ID is derived from that key (ADR-0041), and Convex refuses
//! any other key for it. Every other Convex endpoint Core
//! calls (Relay, projections, connection setup) takes the Controller session, a
//! short-lived JWT, as a bearer token. [`ControllerSessions`] keeps one and
//! renews it before it expires.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tokio::sync::{Mutex, watch};
use tracing::{info, warn};

use nemu_home::DbPool;
use nemu_home::identity::ControllerIdentity;
use nemu_home::relay_crypto::controller_auth::{self, Registration, SessionChallenge};
use nemu_home::relay_crypto::wire::{b64url_decode, b64url_encode};
use nemu_home::system::SystemMonitor;

/// A Controller session this close to expiry is renewed before use.
const RENEW_BEFORE_MS: i64 = 5 * 60 * 1000;

/// What every Convex call answers once Convex refused this Controller as an
/// instance a restore retired (NEM-147, NEM-480): another Controller runs
/// this Home now, so this one stops calling Convex.
pub const REPLACED: &str =
    "this Controller was replaced: its Home was restored onto another Controller";

/// Convex's refusal of a Controller instance a restore retired.
const RETIRED_EPOCH: &str = "retired_epoch";

/// The settings key naming the Controller instance Convex refused as
/// retired, as `<Controller ID>@<identity epoch>`, so a restarted Core stays
/// quiet without asking Convex again. A restore raises the epoch, so a Home
/// restored from a backup carrying it is not taken for the retired one.
pub const RETIRED_INSTANCE_SETTING: &str = "retired_controller_instance";

fn instance_of(identity: &ControllerIdentity) -> String {
    format!("{}@{}", identity.controller_id, identity.identity_epoch)
}

/// Whether a refusal's body is Convex's `retired_epoch`.
fn is_retired_reply(body: &[u8]) -> bool {
    serde_json::from_slice::<JsonValue>(body)
        .ok()
        .and_then(|body| body.get("error").cloned())
        .is_some_and(|code| code == RETIRED_EPOCH)
}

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
    pub nonce: String,
    pub signature: String,
    /// The identity epoch this instance runs at. Convex refuses a session
    /// for an epoch older than the newest the Controller has signed a
    /// projection under: the instance a restore retired (NEM-147).
    pub identity_epoch: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBody {
    pub controller_id: String,
    pub nonce: String,
    pub signature: String,
    /// As [`RegisterBody::identity_epoch`].
    pub identity_epoch: u64,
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

/// How long a Convex HTTP call may take to connect, and in all. Posts share
/// one client, so a hung connection must not hold up the ones after it.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// The client every Convex HTTP call goes through.
pub(crate) fn http_client() -> reqwest::Client {
    http_client_with(CONNECT_TIMEOUT, REQUEST_TIMEOUT)
}

fn http_client_with(connect: Duration, request: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(connect)
        .timeout(request)
        .build()
        .expect("the HTTP client builds with the process's TLS provider")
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
            client: http_client(),
            site_url,
        })
    }

    /// Over plain HTTP, to a fake Convex on this machine.
    #[cfg(feature = "test-support")]
    pub(crate) fn loopback(site_url: &str) -> Self {
        Self {
            client: http_client(),
            site_url: site_url.trim_end_matches('/').to_string(),
        }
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
            if code == RETIRED_EPOCH {
                return Err(REPLACED.to_string());
            }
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
    current: Mutex<Option<ControllerSession>>,
    /// Convex has accepted a registration from this process.
    accepted: AtomicBool,
    /// Convex refused this Controller as an instance a restore retired. For
    /// good: no call reaches Convex after that.
    retired: watch::Sender<bool>,
    /// The Home database that keeps the retirement across restarts, once
    /// [`Self::keep_retirement_in`] named it.
    kept_in: OnceLock<DbPool>,
    /// Hears of every successful Convex call, the passive Convex link signal.
    /// Only the production link has one.
    system: Option<Arc<SystemMonitor>>,
    client: reqwest::Client,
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
        system: Option<Arc<SystemMonitor>>,
    ) -> Self {
        Self {
            transport,
            identity,
            current: Mutex::new(None),
            accepted: AtomicBool::new(false),
            retired: watch::Sender::new(false),
            kept_in: OnceLock::new(),
            system,
            client: http_client(),
        }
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

    /// Whether Convex refused this Controller as an instance a restore
    /// retired. Every call answers [`REPLACED`] from then on, without
    /// reaching Convex.
    pub fn retired(&self) -> bool {
        *self.retired.borrow()
    }

    /// Resolves once Convex refused this Controller as retired, so a
    /// background loop that calls Convex can stop.
    pub async fn until_retired(&self) {
        let mut retired = self.retired.subscribe();
        // The sender lives as long as `self`, so this cannot fail.
        let _ = retired.wait_for(|retired| *retired).await;
    }

    /// Runs `task` until it ends or Convex refuses this Controller as
    /// retired, for the background loops that call Convex.
    pub(crate) fn spawn_until_retired(
        self: &Arc<Self>,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> tokio::task::JoinHandle<()> {
        let sessions = Arc::clone(self);
        tokio::spawn(async move {
            tokio::select! {
                () = task => {}
                () = sessions.until_retired() => {}
            }
        })
    }

    /// Keeps this Controller's retirement in the Home at `db`, and takes up
    /// one kept there before, so a restarted Core makes no Convex call that
    /// would only be refused again.
    pub async fn keep_retirement_in(&self, db: &DbPool) -> Result<(), String> {
        let _ = self.kept_in.set(db.clone());
        if self.retired() {
            return self.record_retirement(db).await;
        }
        let kept = nemu_home::identity::read_setting(db, RETIRED_INSTANCE_SETTING).await?;
        if kept.as_deref() == Some(instance_of(&self.identity).as_str()) {
            self.retire().await;
        }
        Ok(())
    }

    async fn record_retirement(&self, db: &DbPool) -> Result<(), String> {
        nemu_home::identity::write_setting(
            db,
            RETIRED_INSTANCE_SETTING,
            &instance_of(&self.identity),
        )
        .await
    }

    fn refuse_if_retired(&self) -> Result<(), String> {
        if self.retired() {
            Err(REPLACED.to_string())
        } else {
            Ok(())
        }
    }

    /// Notes Convex's refusal of this Controller as retired, once, and
    /// keeps it in the Home when one was named.
    async fn retire(&self) {
        if self.retired.send_replace(true) {
            return;
        }
        warn!(
            controller_id = %self.identity.controller_id,
            "{REPLACED}; no longer calling Convex"
        );
        if let Some(system) = &self.system {
            system.record_controller_replaced();
        }
        if let Some(db) = self.kept_in.get()
            && let Err(error) = self.record_retirement(db).await
        {
            warn!(%error, "keeping the Controller's retirement failed");
        }
    }

    /// `result`, noting a refusal that says this Controller was retired.
    async fn noting_retirement<T>(&self, result: Result<T, String>) -> Result<T, String> {
        if matches!(&result, Err(error) if error == REPLACED) {
            self.retire().await;
        }
        result
    }

    /// Signs a fresh nonce with the identity key, registers with Convex,
    /// and keeps the Controller session Convex returns.
    pub(crate) async fn register_with_convex(&self) -> Result<(), String> {
        self.refuse_if_retired()?;
        let result = self.try_register_with_convex().await;
        self.noting_retirement(result).await
    }

    async fn try_register_with_convex(&self) -> Result<(), String> {
        let identity = &self.identity;
        let nonce_text = self.transport.challenge(&identity.controller_id).await?;
        let nonce = decode_nonce(&nonce_text)?;
        let public_key = identity.keypair.signing_key.verifying_key().to_bytes();
        let signature = controller_auth::sign_registration(
            &identity.keypair.signing_key,
            &Registration {
                controller_id: &identity.controller_id,
                public_key: &public_key,
                name: &identity.name,
                nonce: &nonce,
            },
        );
        let session = self
            .transport
            .register(&RegisterBody {
                controller_id: identity.controller_id.clone(),
                public_key: identity.keypair.public_key_b64.clone(),
                name: identity.name.clone(),
                nonce: nonce_text,
                signature: b64url_encode(&signature),
                identity_epoch: identity.identity_epoch,
            })
            .await?;
        info!(controller_id = %identity.controller_id, "registered controller with Convex");
        self.record_convex_success();
        *self.current.lock().await = Some(session);
        self.accepted.store(true, Ordering::Release);
        Ok(())
    }

    fn record_convex_success(&self) {
        if let Some(system) = &self.system {
            system.record_convex_success();
        }
    }

    /// A Controller session that is good for a while yet, renewing it by a
    /// signed challenge when it is missing or close to expiry.
    pub async fn token(&self) -> Result<String, String> {
        self.refuse_if_retired()?;
        let mut current = self.current.lock().await;
        if let Some(session) = current.as_ref()
            && session.expires_at - RENEW_BEFORE_MS > now_ms()
        {
            return Ok(session.token.clone());
        }
        let session = self.new_session().await;
        let session = self.noting_retirement(session).await?;
        self.record_convex_success();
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
                identity_epoch: identity.identity_epoch,
            })
            .await
    }

    /// GETs a large download from a Convex endpoint with the Controller
    /// session, following its redirect to storage (which drops the session
    /// on the way, being another host). No total timeout: a Cloud backup
    /// takes as long as it takes, so only a stalled read gives up.
    pub async fn download(&self, url: &str) -> Result<reqwest::Response, String> {
        let token = self.token().await?;
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| format!("download client failed: {e}"))?;
        let response = client
            .get(url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| format!("download failed: {e}"))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.invalidate().await;
        }
        Ok(response)
    }

    /// POSTs `body` to a Convex endpoint with the Controller session. A 401
    /// drops the session, so the next call signs a new challenge; a
    /// `retired_epoch` refusal retires this Controller and answers
    /// [`REPLACED`].
    pub async fn post(
        &self,
        url: &str,
        body: &impl Serialize,
    ) -> Result<reqwest::Response, String> {
        let token = self.token().await?;
        let response = self
            .client
            .post(url)
            .bearer_auth(token)
            .json(body)
            .send()
            .await
            .map_err(|e| format!("request failed: {e}"))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.invalidate().await;
        } else if response.status().is_success() {
            self.record_convex_success();
        } else if response.status() == reqwest::StatusCode::CONFLICT {
            return self.unless_retired(response).await;
        }
        Ok(response)
    }

    /// A 409 as it came, unless it is Convex's `retired_epoch`, which
    /// retires this Controller. Reading the body to tell means handing the
    /// caller a copy.
    async fn unless_retired(
        &self,
        response: reqwest::Response,
    ) -> Result<reqwest::Response, String> {
        let status = response.status();
        let headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|e| format!("request failed: {e}"))?;
        if is_retired_reply(&body) {
            self.invalidate().await;
            return self.noting_retirement(Err(REPLACED.to_string())).await;
        }
        let mut copy = http::Response::new(body);
        *copy.status_mut() = status;
        *copy.headers_mut() = headers;
        Ok(reqwest::Response::from(copy))
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn a_convex_post_that_hangs_gives_up_instead_of_holding_later_posts() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let client = super::http_client_with(
            std::time::Duration::from_millis(200),
            std::time::Duration::from_millis(300),
        );

        let posted = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client
                .post(format!("http://{address}/relay/respond"))
                .send(),
        )
        .await
        .expect("the client's own timeout ends the post");
        assert!(posted.unwrap_err().is_timeout());
    }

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
        last_body: Option<serde_json::Value>,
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
                    state.last_body = serde_json::to_value(body).ok();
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
                self.0.state.lock().unwrap().last_body = serde_json::to_value(body).ok();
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
            identity_epoch: nemu_home::identity::INITIAL_IDENTITY_EPOCH,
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
            Some(Arc::new(SystemMonitor::new(
                Arc::new(FakeHost::default()),
                nemu_home::test_support::test_file("health-trend.journal"),
            ))),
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
        let sent = state.last_body.as_ref().expect("a registration body");
        let mut fields: Vec<_> = sent.as_object().unwrap().keys().cloned().collect();
        fields.sort();
        assert_eq!(
            fields,
            [
                "controllerId",
                "identityEpoch",
                "name",
                "nonce",
                "publicKey",
                "signature"
            ],
            "version 2 sends no LAN address"
        );
    }

    #[tokio::test]
    async fn the_registration_and_every_session_state_the_controllers_identity_epoch() {
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let keypair = ControllerKeypair::generate();
        // A restored Home, started at its new epoch.
        let mut restored = (*identity(id_of(&keypair), keypair)).clone();
        restored.identity_epoch = 3;
        let core =
            ControllerSessions::new(Box::new(Shared(fake.clone())), Arc::new(restored), None);
        let sent_epoch =
            || fake.state.lock().unwrap().last_body.as_ref().unwrap()["identityEpoch"].clone();

        core.register_with_convex().await.unwrap();
        assert_eq!(sent_epoch(), 3);

        core.invalidate().await;
        core.token().await.unwrap();
        assert_eq!(fake.state.lock().unwrap().sessions, 2);
        assert_eq!(sent_epoch(), 3);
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

    /// A Convex that refuses this Controller as an instance a restore
    /// retired, as [`HttpTransport`] reports `retired_epoch`.
    struct Retired;

    impl ConvexAuthTransport for Retired {
        fn challenge<'a>(&'a self, _controller_id: &'a str) -> BoxFuture<'a, String> {
            Box::pin(async { Err(REPLACED.to_string()) })
        }

        fn register<'a>(&'a self, _body: &'a RegisterBody) -> BoxFuture<'a, ControllerSession> {
            Box::pin(async { Err(REPLACED.to_string()) })
        }

        fn session<'a>(&'a self, _body: &'a SessionBody) -> BoxFuture<'a, ControllerSession> {
            Box::pin(async { Err(REPLACED.to_string()) })
        }
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_retirement_is_kept_for_this_controller_instance_and_no_later_one() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        let keypair = ControllerKeypair::generate();
        let instance = identity(id_of(&keypair), keypair);
        let retired = ControllerSessions::new(Box::new(Retired), instance.clone(), None);
        retired.keep_retirement_in(&pool).await.unwrap();
        assert_eq!(retired.register_with_convex().await, Err(REPLACED.into()));

        // Core restarts: it asks Convex nothing.
        let fake = FakeConvex::with_ttl(60 * 60 * 1000);
        let restarted =
            ControllerSessions::new(Box::new(Shared(fake.clone())), instance.clone(), None);
        restarted.keep_retirement_in(&pool).await.unwrap();
        assert!(restarted.retired());
        assert_eq!(restarted.token().await, Err(REPLACED.into()));
        assert_eq!(fake.state.lock().unwrap().issued, 0);

        // A restore onto this Controller raises the epoch: a new instance.
        let mut restored = (*instance).clone();
        restored.identity_epoch += 1;
        let restored =
            ControllerSessions::new(Box::new(Shared(fake.clone())), Arc::new(restored), None);
        restored.keep_retirement_in(&pool).await.unwrap();
        assert!(!restored.retired());
        restored.register_with_convex().await.unwrap();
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
