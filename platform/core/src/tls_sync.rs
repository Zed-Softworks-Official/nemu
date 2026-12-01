//! The LAN certificate for `*.lan.nemu.sh` (NEM-122, ADR-0009).
//!
//! The Controller makes the certificate's key pair itself and keeps the
//! private key in its own database; it never leaves the Controller. It sends
//! Convex a CSR for its LAN hostname with its Controller session, Convex
//! orders the certificate on DNS-01 and returns the chain, and Core installs
//! the chain only if it certifies the key Core made. A new key is made for
//! every renewal, 30 days before the certificate expires.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use diesel::prelude::*;
use rustls::pki_types::CertificateDer;
use serde::Deserialize;
use tracing::{info, warn};

use crate::tls::{self, LanTls};
use nemu_db::schema::settings;
use nemu_home::DbPool;
use nemu_home::identity::{get_string, set_string};
use nemu_relay::RelayState;

const POLL_INTERVAL: Duration = Duration::from_secs(180);
/// Renew this long before the certificate expires.
const RENEW_WITHIN_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Send a waiting CSR again after this long, in case an order failed.
const CSR_RESEND: Duration = Duration::from_secs(60 * 60);

/// The key pair waiting for a certificate, and the hostname it is for.
const KEY_PENDING_KEY: &str = "tls_le_pending_key_pem";
const KEY_PENDING_HOSTNAME: &str = "tls_le_pending_hostname";

/// What Convex says about this Controller's LAN certificate.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsStatus {
    pub hostname: String,
    /// The chain ordered for this Controller's latest CSR, if any.
    pub cert_pem: Option<String>,
    /// Unix milliseconds.
    pub expires_at: Option<i64>,
    /// The CSR Convex holds and will order, if any.
    #[serde(default)]
    pub pending_csr_pem: Option<String>,
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Convex's TLS endpoints: Convex in production, a fake CA in tests.
pub trait TlsTransport: Send + Sync {
    /// `None` while the Controller has no LAN hostname. Reports the
    /// fingerprint of the certificate Core serves, so Convex revokes the
    /// one whose key it made only once Core has replaced it.
    fn status<'a>(
        &'a self,
        installed_fingerprint: Option<&'a str>,
    ) -> BoxFuture<'a, Option<TlsStatus>>;
    fn send_csr<'a>(&'a self, csr_pem: &'a str) -> BoxFuture<'a, ()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncOutcome {
    NoHostname,
    /// The installed certificate is for Core's key and not due.
    Current,
    Installed,
    CsrSent,
    /// A CSR is out and Convex has not answered it yet.
    Waiting,
}

/// The CSR schedule, kept in memory: a restart sends the waiting CSR again.
#[derive(Default)]
pub struct CsrClock {
    last_sent: Option<Instant>,
}

/// Each round re-shares the served certificate with the Updater, then, unless
/// the operator supplies the certificate or the Home has no cloud link, syncs
/// it with Convex.
pub fn spawn_tls_sync(state: RelayState, tls: LanTls, operator_files: bool, lan_zone: &str) {
    let cloud = match (&state.convex, operator_files) {
        (_, true) => {
            info!("NEMU_TLS_CERT_PATH set; skipping cloud TLS sync");
            None
        }
        (None, false) => None,
        (Some(link), false) => Some(HttpTransport {
            client: reqwest::Client::new(),
            site_url: link.site_url.trim_end_matches('/').to_string(),
            convex: Arc::clone(&link.sessions),
        }),
    };
    let own_hostname =
        nemu_home::identity::lan_hostname_for(&state.home.identity.controller_id, lan_zone);
    tokio::spawn(async move {
        info!("LAN TLS sync started");
        let mut clock = CsrClock::default();
        loop {
            tls.share_with_updater().await;
            if let Some(transport) = &cloud
                && let Err(error) =
                    sync_once(&state.home.db, transport, &own_hostname, &tls, &mut clock).await
            {
                warn!(%error, "LAN TLS sync failed");
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

struct HttpTransport {
    client: reqwest::Client,
    site_url: String,
    convex: Arc<nemu_relay::registration::ControllerSessions>,
}

impl TlsTransport for HttpTransport {
    fn status<'a>(
        &'a self,
        installed_fingerprint: Option<&'a str>,
    ) -> BoxFuture<'a, Option<TlsStatus>> {
        Box::pin(async move {
            let url = format!("{}/controllers/tls", self.site_url);
            let response = self
                .convex
                .post(
                    &self.client,
                    &url,
                    &serde_json::json!({ "installedFingerprint": installed_fingerprint }),
                )
                .await
                .map_err(|e| format!("tls {e}"))?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !response.status().is_success() {
                return Err(format!("tls status failed ({})", response.status()));
            }
            response
                .json()
                .await
                .map(Some)
                .map_err(|e| format!("tls status decode failed: {e}"))
        })
    }

    fn send_csr<'a>(&'a self, csr_pem: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let url = format!("{}/controllers/tls/csr", self.site_url);
            let response = self
                .convex
                .post(
                    &self.client,
                    &url,
                    &serde_json::json!({ "csrPem": csr_pem }),
                )
                .await
                .map_err(|e| format!("csr {e}"))?;
            if !response.status().is_success() {
                // Convex refuses with a bare code.
                let status = response.status();
                let body: serde_json::Value = response.json().await.unwrap_or_default();
                return Err(format!(
                    "csr refused ({status}) {}",
                    body["error"].as_str().unwrap_or("")
                ));
            }
            Ok(())
        })
    }
}

/// A new ECDSA P-256 key pair, as PEM. It stays in Core's database.
fn new_key_pem() -> Result<String, String> {
    rcgen::KeyPair::generate()
        .map(|key| key.serialize_pem())
        .map_err(|e| format!("tls key: {e}"))
}

/// A CSR for `hostname`, signed by the key in `key_pem`.
pub fn csr_for(key_pem: &str, hostname: &str) -> Result<String, String> {
    let key = rcgen::KeyPair::from_pem(key_pem).map_err(|e| format!("tls key: {e}"))?;
    let mut params = rcgen::CertificateParams::new(vec![hostname.to_string()])
        .map_err(|e| format!("csr params: {e}"))?;
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, hostname);
    params
        .serialize_request(&key)
        .and_then(|csr| csr.pem())
        .map_err(|e| format!("csr: {e}"))
}

/// The SHA-256 of the leaf certificate, hex, as Convex computes it.
pub fn leaf_fingerprint(cert_pem: &str) -> Option<String> {
    use sha2::{Digest, Sha256};
    leaf_der(cert_pem).map(|der| hex::encode(Sha256::digest(der.as_ref())))
}

fn leaf_der(cert_pem: &str) -> Option<CertificateDer<'static>> {
    rustls_pemfile::certs(&mut cert_pem.as_bytes())
        .next()
        .and_then(Result::ok)
}

/// Whether `csr_pem` requests a certificate for the key in `key_pem`.
pub fn csr_is_for(csr_pem: &str, key_pem: &str) -> bool {
    let Ok(key) = rcgen::KeyPair::from_pem(key_pem) else {
        return false;
    };
    let spki = rcgen::PublicKeyData::subject_public_key_info(&key);
    matches!(
        rustls_pemfile::read_one(&mut csr_pem.as_bytes()),
        Ok(Some(rustls_pemfile::Item::Csr(der)))
            if der.windows(spki.len()).any(|window| window == spki)
    )
}

/// Whether the leaf certificate of `cert_pem` certifies the key in
/// `key_pem`: its SubjectPublicKeyInfo appears in the certificate.
pub fn certifies(cert_pem: &str, key_pem: &str) -> bool {
    let Ok(key) = rcgen::KeyPair::from_pem(key_pem) else {
        return false;
    };
    let spki = rcgen::PublicKeyData::subject_public_key_info(&key);
    leaf_der(cert_pem).is_some_and(|der| der.windows(spki.len()).any(|window| window == spki))
}

async fn pending_key(pool: &DbPool) -> Result<Option<(String, String)>, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        Ok(
            match (
                get_string(conn, KEY_PENDING_KEY)?,
                get_string(conn, KEY_PENDING_HOSTNAME)?,
            ) {
                (Some(key), Some(hostname)) => Some((key, hostname)),
                _ => None,
            },
        )
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

async fn set_pending_key(pool: &DbPool, key_pem: &str, hostname: &str) -> Result<(), String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    let (key_pem, hostname) = (key_pem.to_string(), hostname.to_string());
    conn.interact(move |conn| {
        set_string(conn, KEY_PENDING_KEY, &key_pem)?;
        set_string(conn, KEY_PENDING_HOSTNAME, &hostname)
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

async fn clear_pending_key(pool: &DbPool) -> Result<(), String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(|conn| {
        diesel::delete(
            settings::table.filter(settings::key.eq_any([KEY_PENDING_KEY, KEY_PENDING_HOSTNAME])),
        )
        .execute(conn)
        .map(|_| ())
        .map_err(|e| format!("settings delete failed: {e}"))
    })
    .await
    .map_err(|e| format!("db interact error: {e}"))?
}

/// One round, for `own_hostname` only: install a certificate Convex ordered for Core's waiting key,
/// or, when the installed one is missing, not Core's own or due for
/// renewal, make a key and send its CSR.
pub async fn sync_once(
    pool: &DbPool,
    transport: &impl TlsTransport,
    own_hostname: &str,
    tls: &LanTls,
    clock: &mut CsrClock,
) -> Result<SyncOutcome, String> {
    let installed = tls::load_issued_pems(pool).await?;
    let fingerprint = installed
        .as_ref()
        .and_then(|(cert, _)| leaf_fingerprint(cert));
    let Some(status) = transport.status(fingerprint.as_deref()).await? else {
        return Ok(SyncOutcome::NoHostname);
    };
    if status.hostname != own_hostname {
        return Err(format!(
            "refused LAN hostname {} from Convex: this Controller's is {own_hostname}",
            status.hostname
        ));
    }
    let pending = pending_key(pool).await?;

    if let (Some(cert), Some((key, hostname))) = (&status.cert_pem, &pending)
        && hostname == &status.hostname
        && certifies(cert, key)
    {
        let config = tls::server_config_from_pem(cert, key)?;
        tls::persist_issued_tls(pool, cert, key, &status.hostname).await?;
        clear_pending_key(pool).await?;
        tls.install(config, cert, key).await;
        clock.last_sent = None;
        info!(hostname = %status.hostname, "installed LAN certificate for this Controller's own key");
        return Ok(SyncOutcome::Installed);
    }

    let current = match (&status.cert_pem, &installed) {
        (Some(cert), Some((installed_cert, installed_key))) => {
            cert == installed_cert
                && certifies(cert, installed_key)
                && status.expires_at.is_some_and(|expires| {
                    expires - RENEW_WITHIN_MS > chrono::Utc::now().timestamp_millis()
                })
        }
        _ => false,
    };
    if current {
        return Ok(SyncOutcome::Current);
    }

    let key = match pending {
        Some((key, hostname)) if hostname == status.hostname => key,
        _ => {
            let key = new_key_pem()?;
            set_pending_key(pool, &key, &status.hostname).await?;
            clock.last_sent = None;
            key
        }
    };
    // Convex already holds a CSR for this key: resending only makes a
    // second order.
    let held = status
        .pending_csr_pem
        .as_deref()
        .is_some_and(|csr| csr_is_for(csr, &key));
    if held
        || clock
            .last_sent
            .is_some_and(|sent| sent.elapsed() < CSR_RESEND)
    {
        return Ok(SyncOutcome::Waiting);
    }
    transport
        .send_csr(&csr_for(&key, &status.hostname)?)
        .await?;
    clock.last_sent = Some(Instant::now());
    info!(hostname = %status.hostname, "sent a CSR for the LAN certificate");
    Ok(SyncOutcome::CsrSent)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    const HOSTNAME: &str = "nemu-00000000feedbeef.lan.nemu.sh";

    /// Convex and its CA, faked: it hands back whatever certificate the test
    /// issues, and records each CSR.
    struct FakeConvex {
        status: Mutex<Option<TlsStatus>>,
        csrs: Mutex<Vec<String>>,
        reported: Mutex<Option<String>>,
    }

    impl FakeConvex {
        fn new() -> Self {
            Self {
                status: Mutex::new(Some(TlsStatus {
                    hostname: HOSTNAME.to_string(),
                    cert_pem: None,
                    expires_at: None,
                    pending_csr_pem: None,
                })),
                csrs: Mutex::default(),
                reported: Mutex::default(),
            }
        }

        fn serve(&self, cert_pem: String, expires_in_days: i64) {
            let mut status = self.status.lock().unwrap();
            let status = status.as_mut().unwrap();
            status.pending_csr_pem = None;
            status.cert_pem = Some(cert_pem);
            status.expires_at =
                Some(chrono::Utc::now().timestamp_millis() + expires_in_days * 24 * 60 * 60 * 1000);
        }

        fn csrs(&self) -> Vec<String> {
            self.csrs.lock().unwrap().clone()
        }
    }

    impl TlsTransport for FakeConvex {
        fn status<'a>(
            &'a self,
            installed_fingerprint: Option<&'a str>,
        ) -> BoxFuture<'a, Option<TlsStatus>> {
            Box::pin(async move {
                *self.reported.lock().unwrap() = installed_fingerprint.map(str::to_string);
                Ok(self.status.lock().unwrap().clone())
            })
        }

        fn send_csr<'a>(&'a self, csr_pem: &'a str) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.csrs.lock().unwrap().push(csr_pem.to_string());
                self.status
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .pending_csr_pem = Some(csr_pem.to_string());
                Ok(())
            })
        }
    }

    /// A certificate for `hostname` and the public half of `key_pem`, from a
    /// throwaway CA, as Let's Encrypt would issue for the CSR.
    fn issue_for(key_pem: &str) -> String {
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = rcgen::CertifiedIssuer::self_signed(ca_params, ca_key).unwrap();
        let subject = rcgen::KeyPair::from_pem(key_pem).unwrap();
        rcgen::CertificateParams::new(vec![HOSTNAME.to_string()])
            .unwrap()
            .signed_by(&subject, &ca)
            .unwrap()
            .pem()
    }

    async fn fresh_pool() -> DbPool {
        let pool = nemu_db::test_pool();
        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            diesel::delete(settings::table.filter(settings::key.like("tls_le_%"))).execute(conn)
        })
        .await
        .unwrap()
        .unwrap();
        pool
    }

    fn shared() -> LanTls {
        LanTls::new(None)
    }

    #[test]
    fn a_csr_names_the_hostname_and_carries_no_private_key() {
        let key = new_key_pem().unwrap();
        let csr = csr_for(&key, HOSTNAME).unwrap();

        assert!(csr.starts_with("-----BEGIN CERTIFICATE REQUEST-----"));
        assert!(!csr.contains("PRIVATE KEY"));
        let der = rustls_pemfile::read_one(&mut csr.as_bytes())
            .unwrap()
            .unwrap();
        let rustls_pemfile::Item::Csr(der) = der else {
            panic!("not a CSR");
        };
        assert!(
            der.windows(HOSTNAME.len())
                .any(|w| w == HOSTNAME.as_bytes())
        );
    }

    #[test]
    fn a_certificate_certifies_only_the_key_it_was_issued_for() {
        let ours = new_key_pem().unwrap();
        let theirs = new_key_pem().unwrap();
        let cert = issue_for(&ours);

        assert!(certifies(&cert, &ours));
        assert!(!certifies(&cert, &theirs));
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn core_makes_its_key_sends_a_csr_and_installs_the_chain_for_that_key() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        let convex = FakeConvex::new();
        let tls = shared();
        let mut clock = CsrClock::default();

        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::CsrSent
        );
        let (key, hostname) = pending_key(&pool).await.unwrap().unwrap();
        assert_eq!(hostname, HOSTNAME);
        assert_eq!(convex.csrs().len(), 1);

        // Until Convex answers, the same key waits and the CSR is not resent.
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::Waiting
        );
        assert_eq!(pending_key(&pool).await.unwrap().unwrap().0, key);
        assert_eq!(convex.csrs().len(), 1);

        let cert = issue_for(&key);
        convex.serve(cert.clone(), 90);
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::Installed
        );
        assert_eq!(
            tls::load_issued_pems(&pool).await.unwrap(),
            Some((cert.clone(), key))
        );
        assert!(pending_key(&pool).await.unwrap().is_none());
        assert!(tls.served().read().unwrap().is_some());

        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::Current
        );
        assert_eq!(convex.csrs().len(), 1);
        // Core tells Convex which certificate it now serves.
        assert_eq!(
            convex.reported.lock().unwrap().clone(),
            leaf_fingerprint(&cert)
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_csr_convex_holds_is_not_resent_even_after_a_restart() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        let convex = FakeConvex::new();
        let tls = shared();
        sync_once(&pool, &convex, HOSTNAME, &tls, &mut CsrClock::default())
            .await
            .unwrap();

        // A restarted Core has forgotten when it sent the CSR.
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut CsrClock::default())
                .await
                .unwrap(),
            SyncOutcome::Waiting
        );
        assert_eq!(convex.csrs().len(), 1);

        // Convex dropped it: Core sends it again.
        convex
            .status
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .pending_csr_pem = None;
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut CsrClock::default())
                .await
                .unwrap(),
            SyncOutcome::CsrSent
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_hostname_that_is_not_this_controllers_is_refused_and_no_csr_is_sent() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        let convex = FakeConvex::new();
        let tls = shared();
        let mut clock = CsrClock::default();

        let refused = sync_once(
            &pool,
            &convex,
            "nemu-0123456789abcdef0123456789abcdef.lan.nemu.sh",
            &tls,
            &mut clock,
        )
        .await;

        assert!(refused.is_err());
        assert!(convex.csrs().is_empty());
        assert_eq!(pending_key(&pool).await.unwrap(), None);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_certificate_for_any_other_key_is_never_installed() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        let convex = FakeConvex::new();
        let tls = shared();
        let mut clock = CsrClock::default();
        sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
            .await
            .unwrap();

        // A certificate whose key someone else holds, Convex included.
        convex.serve(issue_for(&new_key_pem().unwrap()), 90);

        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::Waiting
        );
        assert_eq!(tls::load_issued_pems(&pool).await.unwrap(), None);
        assert!(tls.served().read().unwrap().is_none());
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn renewal_makes_a_new_key_30_days_before_expiry() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        let convex = FakeConvex::new();
        let updater_dir =
            std::env::temp_dir().join(format!("nemu-tls-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&updater_dir).unwrap();
        let copy = updater_dir.join("lan-tls.pem");
        let tls = LanTls::new(Some(copy.clone()));
        let mut clock = CsrClock::default();
        sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
            .await
            .unwrap();
        let (first_key, _) = pending_key(&pool).await.unwrap().unwrap();
        convex.serve(issue_for(&first_key), 29);
        sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
            .await
            .unwrap();

        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::CsrSent
        );
        let (renewal_key, _) = pending_key(&pool).await.unwrap().unwrap();
        assert_ne!(renewal_key, first_key);
        assert_eq!(convex.csrs().len(), 2);
        // The installed certificate keeps serving until the new one arrives.
        assert_eq!(
            tls::load_issued_pems(&pool)
                .await
                .unwrap()
                .map(|(_, key)| key),
            Some(first_key.clone())
        );
        let first_cert = tls::load_issued_pems(&pool).await.unwrap().unwrap().0;
        assert_eq!(
            std::fs::read_to_string(&copy).unwrap(),
            format!("{first_cert}{first_key}")
        );

        let renewed = issue_for(&renewal_key);
        convex.serve(renewed.clone(), 90);
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::Installed
        );
        // The Updater serves the renewed certificate too (ADR-0043).
        assert_eq!(
            std::fs::read_to_string(&copy).unwrap(),
            format!("{renewed}{renewal_key}")
        );
        let _ = std::fs::remove_dir_all(updater_dir);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_certificate_whose_key_convex_made_is_replaced_by_one_for_cores_key() {
        let _home = nemu_db::HOME_TABLES.lock().await;
        let pool = fresh_pool().await;
        // Before NEM-122, Core installed a certificate and key from Convex.
        let convex_key = new_key_pem().unwrap();
        let legacy = issue_for(&convex_key);
        tls::persist_issued_tls(&pool, &legacy, &convex_key, HOSTNAME)
            .await
            .unwrap();
        let convex = FakeConvex::new();
        let tls = shared();
        let mut clock = CsrClock::default();

        // Convex no longer serves the certificate whose key it made.
        assert_eq!(
            sync_once(&pool, &convex, HOSTNAME, &tls, &mut clock)
                .await
                .unwrap(),
            SyncOutcome::CsrSent
        );
        let (key, _) = pending_key(&pool).await.unwrap().unwrap();
        assert_ne!(key, convex_key);
    }
}
