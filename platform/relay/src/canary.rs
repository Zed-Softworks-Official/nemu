//! Core's second registration, with the Canary Convex, kept while the Home
//! is on Canary (ADR-0045). It is the production registration's twin: the
//! same Controller identity, challenge signing and session handling, pointed
//! at the site URL the Canary Release manifest names. Its Relay loop answers
//! on the Canary Convex, and the projection outboxes publish to it on their
//! own schedule, so a Canary Convex that is down never holds up production.
//! It reports the Claim window there too, so the Canary dashboard can list
//! an unclaimed Canary Controller on the user's network.
//!
//! The Home remembers the Canary Convex it registered with in the setting
//! [`CANARY_CONVEX_SITE_URL_SETTING`], written before Core first contacts
//! it and deleted only once it has deregistered. That lets a Home back on
//! Stable, where the Updater names no Canary Convex, find the one to leave,
//! even after a restart.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tracing::{info, warn};

use nemu_home::canary_convex::CanaryConvexRegistration;
use nemu_home::identity::{clear_setting_if, read_setting, write_setting};
use nemu_home::pairing::invitations::InvitationOutbox;
use nemu_home::pairing::outbox::{
    ConvexDeployment, Outbox, begin_canary_delivery, publish_pending,
};
use nemu_home::pairing::routing::RoutingOutbox;
use nemu_home::updater_control::UpdaterControl;

use crate::claim_window::spawn_claim_window_reports;
use crate::client::{run_link, spawn_publishers};
use crate::link::LinkOffers;
use crate::outbox_sink::HttpSink;
use crate::state::{ConvexLink, RelayState};

/// The Canary Convex site URL this Home holds a registration with.
pub const CANARY_CONVEX_SITE_URL_SETTING: &str = "canary_convex_site_url";

/// What Convex refuses a session with once it holds nothing for the
/// Controller, which is what deregistering leaves.
const UNKNOWN_CONTROLLER: &str = "unknown_controller";

const MIN_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(5 * 60);

/// Builds the link to a Canary Convex site URL.
type Connect = dyn Fn(&str) -> Result<ConvexLink, String> + Send + Sync;

/// The Canary Convex registration: none, running, or leaving.
pub struct CanaryRegistration {
    state: RelayState,
    offers: Option<Arc<dyn LinkOffers>>,
    connect: Arc<Connect>,
    tasks: Mutex<Tasks>,
}

#[derive(Default)]
struct Tasks {
    /// The running registration's Relay loop and publishers.
    running: Vec<JoinHandle<()>>,
    /// The Canary Convex site URL the running registration uses.
    running_site_url: Option<String>,
    /// A deregistration from the Canary Convex at this site URL, retrying in
    /// the background.
    leaving: Option<(String, JoinHandle<()>)>,
}

impl Drop for Tasks {
    /// A registration that goes away takes its tasks with it.
    fn drop(&mut self) {
        for task in self.running.drain(..) {
            task.abort();
        }
        if let Some((_, task)) = self.leaving.take() {
            task.abort();
        }
    }
}

impl Tasks {
    fn running_with(&self, site_url: &str) -> bool {
        self.running_site_url.as_deref() == Some(site_url)
    }

    fn leaving_from(&self, site_url: &str) -> bool {
        self.leaving
            .as_ref()
            .is_some_and(|(leaving, task)| leaving == site_url && !task.is_finished())
    }

    fn stop(&mut self, state: &RelayState) {
        for task in self.running.drain(..) {
            task.abort();
        }
        self.running_site_url = None;
        *state
            .canary
            .write()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
    }
}

impl CanaryRegistration {
    /// `connect` builds the link to a Canary Convex site URL; Core passes
    /// [`ConvexLink::canary`]. `offers` answers browsers' Local link offers
    /// that arrive through the Canary Convex.
    pub fn new(
        state: RelayState,
        offers: Option<Arc<dyn LinkOffers>>,
        connect: impl Fn(&str) -> Result<ConvexLink, String> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            state,
            offers,
            connect: Arc::new(connect),
            tasks: Mutex::default(),
        })
    }

    /// Brings the registration in line with the Canary Convex the Updater
    /// reports: registers with it, or deregisters a remembered one when it
    /// reports none. When the Updater can't be read, a remembered
    /// registration is kept. A registration already in line is left as it
    /// is, so this runs after every status read. Never waits on the Canary
    /// Convex.
    pub async fn reconcile(&self, reported: Result<Option<String>, String>) {
        let remembered = match self.remembered().await {
            Ok(remembered) => remembered,
            Err(error) => {
                warn!(%error, "reading the Canary Convex registration failed");
                return;
            }
        };
        let site_url = match reported {
            Ok(Some(site_url)) => site_url,
            Ok(None) if remembered.is_some() => return self.leave().await,
            Ok(None) => return,
            Err(error) => match remembered.clone() {
                Some(site_url) => {
                    warn!(%error, "the Updater can't be read; keeping the Canary registration");
                    site_url
                }
                None => return,
            },
        };
        if let Some(previous) = remembered.filter(|previous| *previous != site_url) {
            let mut tasks = self.tasks.lock().await;
            if !tasks.leaving_from(&previous) {
                self.spawn_deregister(&mut tasks, previous);
            }
        }
        if let Err(error) = self.start(&site_url, Confirm::InBackground).await {
            warn!(%error, "starting the Canary Convex registration failed");
        }
    }

    /// Reconciles with the Canary Convex the Updater reports at startup, as
    /// Core does when it starts, and again, backing off, until the Updater
    /// has answered once.
    pub fn spawn_startup_reconcile(
        self: &Arc<Self>,
        updater: Arc<dyn UpdaterControl>,
    ) -> JoinHandle<()> {
        let registration = Arc::clone(self);
        tokio::spawn(async move {
            let mut retry = MIN_RETRY;
            loop {
                let updater = Arc::clone(&updater);
                let reported = tokio::task::spawn_blocking(move || updater.status_check())
                    .await
                    .map_err(|error| error.to_string())
                    .and_then(|status| status.map(|status| status.canary_convex_site_url));
                let answered = reported.is_ok();
                registration.reconcile(reported).await;
                if answered {
                    break;
                }
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(MAX_RETRY);
            }
        })
    }

    /// Registers with the Canary Convex at `site_url` and publishes every
    /// projection there, returning once both are done, then keeps the
    /// registration running. On failure it leaves again, so nothing stays
    /// behind in the Canary Convex.
    pub async fn join(&self, site_url: &str) -> Result<(), String> {
        let joined = self.start(site_url, Confirm::BeforeReturning).await;
        if joined.is_err() {
            self.leave().await;
        }
        joined
    }

    /// Stops the Canary registration and deregisters from the Canary Convex,
    /// which deletes every row it holds for this Controller. Returns at
    /// once; a failed deregister retries in the background until it
    /// succeeds, and again after a restart.
    pub async fn leave(&self) {
        let mut tasks = self.tasks.lock().await;
        tasks.stop(&self.state);
        match self.remembered().await {
            Ok(Some(site_url)) if !tasks.leaving_from(&site_url) => {
                self.spawn_deregister(&mut tasks, site_url);
            }
            Ok(_) => {}
            Err(error) => warn!(%error, "reading the Canary Convex registration failed"),
        }
    }

    async fn remembered(&self) -> Result<Option<String>, String> {
        read_setting(&self.state.home.db, CANARY_CONVEX_SITE_URL_SETTING).await
    }

    async fn start(&self, site_url: &str, confirm: Confirm) -> Result<(), String> {
        let mut tasks = self.tasks.lock().await;
        if confirm == Confirm::InBackground && tasks.running_with(site_url) {
            return Ok(());
        }
        if let Some((leaving, _)) = &tasks.leaving
            && leaving == site_url
            && let Some((_, task)) = tasks.leaving.take()
        {
            task.abort();
        }
        tasks.stop(&self.state);
        let link = (self.connect)(site_url)?;
        if self.remembered().await?.as_deref() != Some(site_url) {
            begin_canary_delivery(&self.state.home).await?;
            write_setting(
                &self.state.home.db,
                CANARY_CONVEX_SITE_URL_SETTING,
                site_url,
            )
            .await?;
        }
        if confirm == Confirm::BeforeReturning {
            link.sessions.register_with_convex().await?;
            self.publish_everything(&link).await?;
        }
        info!(%site_url, "keeping a Canary Convex registration");
        *self
            .state
            .canary
            .write()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(link.clone());
        tasks.running = spawn_publishers(&self.state, &link, ConvexDeployment::Canary).into();
        tasks.running_site_url = Some(site_url.to_owned());
        tasks.running.push(spawn_claim_window_reports(
            self.state.home.db.clone(),
            &link.site_url,
            link.sessions.clone(),
        ));
        let (state, offers) = (self.state.clone(), self.offers.clone());
        tasks.running.push(tokio::spawn(async move {
            if confirm == Confirm::InBackground
                && let Err(error) = link.sessions.register_with_convex().await
            {
                warn!(%error, "Canary Convex registration failed; the Relay loop retries");
            }
            run_link(state, link, ConvexDeployment::Canary, offers).await;
        }));
        Ok(())
    }

    async fn publish_everything(&self, link: &ConvexLink) -> Result<(), String> {
        drain::<RoutingOutbox>(&self.state, link, "/membership/publish").await?;
        drain::<InvitationOutbox>(&self.state, link, "/invitations/publish").await
    }

    fn spawn_deregister(&self, tasks: &mut Tasks, site_url: String) {
        if let Some((_, task)) = tasks.leaving.take() {
            task.abort();
        }
        let (db, connect) = (self.state.home.db.clone(), self.connect.clone());
        let leaving = site_url.clone();
        let task = tokio::spawn(async move {
            let mut retry = MIN_RETRY;
            loop {
                match deregister(connect.as_ref(), &site_url).await {
                    Ok(()) => break,
                    Err(error) => {
                        warn!(%error, %site_url, "deregistering from the Canary Convex failed; retrying");
                        tokio::time::sleep(retry).await;
                        retry = (retry * 2).min(MAX_RETRY);
                    }
                }
            }
            info!(%site_url, "deregistered from the Canary Convex");
            while let Err(error) =
                clear_setting_if(&db, CANARY_CONVEX_SITE_URL_SETTING, &site_url).await
            {
                warn!(%error, "forgetting the Canary Convex registration failed; retrying");
                tokio::time::sleep(MIN_RETRY).await;
            }
        });
        tasks.leaving = Some((leaving, task));
    }
}

impl CanaryConvexRegistration for CanaryRegistration {
    fn join<'a>(
        &'a self,
        site_url: &'a str,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(CanaryRegistration::join(self, site_url))
    }

    fn leave(&self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(CanaryRegistration::leave(self))
    }

    fn reconcile(
        &self,
        reported: Option<String>,
    ) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(CanaryRegistration::reconcile(self, Ok(reported)))
    }
}

/// Whether [`CanaryRegistration::start`] registers and publishes before it
/// returns, or leaves both to the running registration.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Confirm {
    BeforeReturning,
    InBackground,
}

async fn drain<O: Outbox>(state: &RelayState, link: &ConvexLink, path: &str) -> Result<(), String>
where
    HttpSink: nemu_home::pairing::outbox::Sink<O::Signed>,
{
    let sink = HttpSink::new(&link.site_url, path, link.sessions.clone());
    while publish_pending::<O>(&state.home, ConvexDeployment::Canary, &sink).await? > 0 {}
    Ok(())
}

/// One deregistration. A Canary Convex that no longer knows the Controller
/// has nothing left to delete.
async fn deregister(connect: &Connect, site_url: &str) -> Result<(), String> {
    let link = connect(site_url)?;
    let response = match link
        .sessions
        .post(&link.url("/controllers/deregister"), &json!({}))
        .await
    {
        Err(error) if error.contains(UNKNOWN_CONTROLLER) => return Ok(()),
        response => response?,
    };
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        Err(format!("deregister failed ({status})"))
    }
}
