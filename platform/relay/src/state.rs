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

/// A cloud link to one Convex deployment. It exists only whole: a site URL
/// whose Controller sessions were built, so no half-configured link reaches
/// the Relay loop.
#[derive(Clone)]
pub struct ConvexLink {
    /// The Convex HTTP site.
    pub site_url: String,
    /// Registration and the Controller session with Convex (NEM-134).
    pub sessions: Arc<ControllerSessions>,
    /// The live functions the Relay loop subscribes to and answers with.
    pub live: Arc<dyn Live>,
}

impl ConvexLink {
    /// The main registration: `NEMU_CONVEX_SITE_URL`, with `NEMU_CONVEX_URL`
    /// when it overrides the cloud URL. Its Convex calls feed the Convex
    /// link reading of the System status.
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

    /// The Canary Convex at `site_url`, from the Canary Release manifest
    /// (ADR-0045). It is not the Home's Convex link, so the System status
    /// never hears of it.
    pub fn canary(site_url: &str, identity: Arc<ControllerIdentity>) -> Result<Self, String> {
        let sessions =
            ControllerSessions::new(Box::new(HttpTransport::new(site_url)?), identity, None);
        Ok(Self::over(site_url, None, sessions))
    }

    /// A link to a fake Convex over plain HTTP on this machine, which has no
    /// live functions, so the Relay loop reads its mailbox over HTTP.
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

    /// This link, with its live functions served by `live`.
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

/// What the Relay transport runs on: the Home, plus the cloud links and the
/// Relay-only state.
#[derive(Clone)]
pub struct RelayState {
    pub home: Home,
    /// The production Convex link. `None` without a usable Convex site URL.
    pub convex: Option<ConvexLink>,
    /// The Canary Convex link, while the Home holds a Canary registration
    /// (ADR-0045). [`crate::CanaryRegistration`] sets it.
    pub(crate) canary: Arc<RwLock<Option<ConvexLink>>>,
    /// Live capability watches on either path (NEM-132). Memory only.
    pub capability_watches: Arc<CapabilityWatches>,
    /// The open Local links, where their Access Clients' pushes go.
    pub open_links: Arc<OpenLinks>,
    /// Service log tails, each on the Local link it started on.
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

    /// The link to `deployment`, while there is one.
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
