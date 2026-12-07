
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

use crate::claim_window::spawn_claim_window_reports;
use crate::client::{run_link, spawn_publishers};
use crate::link::LinkOffers;
use crate::outbox_sink::HttpSink;
use crate::state::{ConvexLink, RelayState};

pub const CANARY_CONVEX_SITE_URL_SETTING: &str = "canary_convex_site_url";

const UNKNOWN_CONTROLLER: &str = "unknown_controller";

const MIN_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(5 * 60);

type Connect = dyn Fn(&str) -> Result<ConvexLink, String> + Send + Sync;

pub struct CanaryRegistration {
    state: RelayState,
    offers: Option<Arc<dyn LinkOffers>>,
    connect: Arc<Connect>,
    tasks: Mutex<Tasks>,
}

#[derive(Default)]
struct Tasks {
    running: Vec<JoinHandle<()>>,
    running_site_url: Option<String>,
    leaving: Option<(String, JoinHandle<()>)>,
}

impl Drop for Tasks {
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
                    warn!(%error, "keeping the remembered Canary registration");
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

    pub async fn join(&self, site_url: &str) -> Result<(), String> {
        let joined = self.start(site_url, Confirm::BeforeReturning).await;
        if joined.is_err() {
            self.leave().await;
        }
        joined
    }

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
        let mut rejoining = false;
        if let Some((leaving, _)) = &tasks.leaving
            && leaving == site_url
            && let Some((_, task)) = tasks.leaving.take()
        {
            task.abort();
            rejoining = true;
        }
        tasks.stop(&self.state);
        let link = (self.connect)(site_url)?;
        link.sessions
            .keep_retirement_in(&self.state.home.db)
            .await?;
        if rejoining || self.remembered().await?.as_deref() != Some(site_url) {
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
        reported: Result<Option<String>, String>,
    ) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(CanaryRegistration::reconcile(self, reported))
    }
}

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
