use std::sync::{Arc, RwLock};

use nemu_home::Home;
use nemu_home::identity::ControllerIdentity;
use nemu_home::pairing::outbox::ConvexDeployment;
use nemu_home::system::SystemMonitor;

use crate::live::{ConvexLive, Live};
use crate::open_links::OpenLinks;
use crate::registration::{ControllerSessions, HttpTransport, convex_cloud_url};
use crate::tails::ServiceLogTails;
use crate::watches::CapabilityWatches;

#[derive(Clone)]
pub struct ConvexLink {
    pub site_url: String,
    pub sessions: Arc<ControllerSessions>,
    pub live: Arc<dyn Live>,
}

impl ConvexLink {
    pub fn production(
        site_url: &str,
        cloud_url_override: Option<&str>,
        identity: Arc<ControllerIdentity>,
        system: Arc<SystemMonitor>,
    ) -> Result<Self, String> {
        let sessions = ControllerSessions::new(
            Box::new(HttpTransport::new(site_url)?),
            identity,
            Some(system),
        );
        Ok(Self::over(site_url, cloud_url_override, sessions))
    }

    pub fn canary(site_url: &str, identity: Arc<ControllerIdentity>) -> Result<Self, String> {
        let sessions =
            ControllerSessions::new(Box::new(HttpTransport::new(site_url)?), identity, None);
        Ok(Self::over(site_url, None, sessions))
    }

    #[cfg(feature = "test-support")]
    pub fn loopback(
        site_url: &str,
        identity: Arc<ControllerIdentity>,
        system: Option<Arc<SystemMonitor>>,
    ) -> Self {
        let sessions = ControllerSessions::new(
            Box::new(HttpTransport::loopback(site_url)),
            identity,
            system,
        );
        Self {
            site_url: site_url.trim_end_matches('/').to_string(),
            sessions: Arc::new(sessions),
            live: Arc::new(crate::live::NoLive),
        }
    }

    #[cfg(feature = "test-support")]
    pub fn with_live(self, live: Arc<dyn Live>) -> Self {
        Self { live, ..self }
    }

    fn over(
        site_url: &str,
        cloud_url_override: Option<&str>,
        sessions: ControllerSessions,
    ) -> Self {
        Self {
            site_url: site_url.trim_end_matches('/').to_string(),
            live: Arc::new(ConvexLive::new(&convex_cloud_url(
                site_url,
                cloud_url_override,
            ))),
            sessions: Arc::new(sessions),
        }
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("{}{path}", self.site_url)
    }
}

#[derive(Clone)]
pub struct RelayState {
    pub home: Home,
    pub convex: Option<ConvexLink>,
    pub(crate) canary: Arc<RwLock<Option<ConvexLink>>>,
    pub capability_watches: Arc<CapabilityWatches>,
    pub open_links: Arc<OpenLinks>,
    pub service_log_tails: Arc<ServiceLogTails>,
}

impl RelayState {
    pub fn new(home: Home, convex: Option<ConvexLink>) -> Self {
        Self {
            home,
            convex,
            canary: Arc::default(),
            capability_watches: Arc::default(),
            open_links: Arc::default(),
            service_log_tails: Arc::default(),
        }
    }

    pub(crate) fn link(&self, deployment: ConvexDeployment) -> Option<ConvexLink> {
        match deployment {
            ConvexDeployment::Production => self.convex.clone(),
            ConvexDeployment::Canary => self
                .canary
                .read()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone(),
        }
    }
}
