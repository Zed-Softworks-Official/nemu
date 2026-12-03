//! The Home's registration with the Canary Convex (ADR-0045), as the
//! Release channel switch sees it. The cloud link lives in `nemu-relay`;
//! Core hands it to the Home once it has built it.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use tokio::sync::{Mutex, MutexGuard};

type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Joins and leaves the Canary Convex.
pub trait CanaryConvexRegistration: Send + Sync {
    /// Registers with the Canary Convex at `site_url` and publishes every
    /// projection there before it returns. On failure nothing stays behind.
    fn join<'a>(&'a self, site_url: &'a str) -> Pending<'a, Result<(), String>>;
    /// Deregisters from the Canary Convex. Returns at once; a failed
    /// deregister retries in the background.
    fn leave(&self) -> Pending<'_, ()>;
    /// Brings the registration in line with the Canary Convex site URL the
    /// Updater reports, `None` on Stable. Leaves one already in line as it
    /// is.
    fn reconcile(&self, reported: Option<String>) -> Pending<'_, ()>;
}

/// The Canary Convex registration, once Core has handed it over, and the
/// lock that keeps one channel switch at a time.
#[derive(Default)]
pub struct CanaryConvex {
    registration: OnceLock<Arc<dyn CanaryConvexRegistration>>,
    switching: Mutex<()>,
}

/// What a switch to Canary answers when the Home has no Canary Convex
/// registration to join.
const NOT_KEPT: &str = "this Home keeps no Canary Convex registration";

impl CanaryConvex {
    /// Hands over the registration. Core does this once, at startup.
    pub fn keep(&self, registration: Arc<dyn CanaryConvexRegistration>) {
        if self.registration.set(registration).is_err() {
            tracing::warn!("the Canary Convex registration was already handed over");
        }
    }

    pub(crate) async fn switching(&self) -> MutexGuard<'_, ()> {
        self.switching.lock().await
    }

    pub(crate) async fn join(&self, site_url: &str) -> Result<(), String> {
        match self.registration.get() {
            Some(registration) => registration.join(site_url).await,
            None => Err(NOT_KEPT.to_string()),
        }
    }

    /// Follows the Canary Convex site URL a Release status reports, unless
    /// a channel switch is running, which decides for itself.
    pub(crate) async fn follow(&self, reported: Option<String>) {
        let Some(registration) = self.registration.get() else {
            return;
        };
        if let Ok(_idle) = self.switching.try_lock() {
            registration.reconcile(reported).await;
        }
    }

    pub(crate) async fn leave(&self) {
        if let Some(registration) = self.registration.get() {
            registration.leave().await;
        }
    }
}
