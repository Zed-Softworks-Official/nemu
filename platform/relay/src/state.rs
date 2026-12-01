use std::sync::Arc;

use nemu_home::Home;

use crate::local_links::LocalLinks;
use crate::registration::ControllerSessions;
use crate::tails::ServiceLogTails;
use crate::watches::CapabilityWatches;

/// The cloud link to Convex. It exists only whole: a site URL whose
/// Controller sessions were built, so no half-configured link reaches the
/// Relay loop or LAN TLS sync.
#[derive(Clone)]
pub struct ConvexLink {
    /// `NEMU_CONVEX_SITE_URL`: the Convex HTTP site.
    pub site_url: String,
    /// Registration and the Controller session with Convex (NEM-134).
    pub sessions: Arc<ControllerSessions>,
    /// `NEMU_CONVEX_URL`: the Convex cloud URL, when it isn't derived from
    /// the site URL.
    pub cloud_url_override: Option<String>,
}

/// What the Relay transport runs on: the Home, plus the cloud link and the
/// Relay-only state.
#[derive(Clone)]
pub struct RelayState {
    pub home: Home,
    /// `None` without a usable Convex site URL.
    pub convex: Option<ConvexLink>,
    /// Live capability watches on either path (NEM-132). Memory only.
    pub capability_watches: Arc<CapabilityWatches>,
    /// The open Local links, where their Access Clients' pushes go.
    pub local_links: Arc<LocalLinks>,
    /// Service log tails, each on the Local link it started on.
    pub service_log_tails: Arc<ServiceLogTails>,
}

impl RelayState {
    pub fn new(home: Home, convex: Option<ConvexLink>) -> Self {
        Self {
            home,
            convex,
            capability_watches: Arc::default(),
            local_links: Arc::default(),
            service_log_tails: Arc::default(),
        }
    }
}
