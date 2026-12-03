//! The Home's registration with the Canary Convex (ADR-0045), as the
//! Release channel switch sees it. The cloud link lives in `nemu-relay`;
//! Core hands it to the Home once it has built it.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::sync::{Mutex, MutexGuard};
use tokio::task::JoinHandle;

use crate::updater_control::{ReleaseStatus, UpdaterControl};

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
    /// is. When the site URL isn't known, keeps a remembered registration.
    fn reconcile(&self, reported: Result<Option<String>, String>) -> Pending<'_, ()>;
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

    /// Follows the Canary Convex a Release status reports, unless a channel
    /// switch is running, which decides for itself. The Updater reports it
    /// whenever it learns it, which can happen without a switch through
    /// Core: a restore, an installer run, or a manifest naming a new one.
    /// When the status can't be read, or names no Canary Convex yet on
    /// Canary, a remembered registration is kept.
    pub(crate) async fn follow(&self, status: Result<&ReleaseStatus, String>) {
        let Some(registration) = self.registration.get() else {
            return;
        };
        let reported = status.and_then(|status| {
            match (status.channel.as_str(), &status.canary_convex_site_url) {
                ("stable", _) => Ok(None),
                (_, Some(site_url)) => Ok(Some(site_url.clone())),
                (_, None) => Err("the Canary channel names no Canary Convex yet".to_string()),
            }
        });
        if let Ok(_idle) = self.switching.try_lock() {
            registration.reconcile(reported).await;
        }
    }

    /// Follows the Release status at startup, as Core does when it starts,
    /// and again, backing off, until the Updater has answered once.
    pub fn spawn_startup_follow(
        self: &Arc<Self>,
        updater: Arc<dyn UpdaterControl>,
    ) -> JoinHandle<()> {
        const MIN_RETRY: Duration = Duration::from_secs(1);
        const MAX_RETRY: Duration = Duration::from_secs(5 * 60);
        let canary_convex = Arc::clone(self);
        tokio::spawn(async move {
            let mut retry = MIN_RETRY;
            loop {
                let updater = Arc::clone(&updater);
                let status = tokio::task::spawn_blocking(move || updater.status_check())
                    .await
                    .map_err(|error| error.to_string())
                    .and_then(|status| status);
                let answered = status.is_ok();
                canary_convex
                    .follow(status.as_ref().map_err(Clone::clone))
                    .await;
                if answered {
                    break;
                }
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(MAX_RETRY);
            }
        })
    }

    pub(crate) async fn leave(&self) {
        if let Some(registration) = self.registration.get() {
            registration.leave().await;
        }
    }
}
