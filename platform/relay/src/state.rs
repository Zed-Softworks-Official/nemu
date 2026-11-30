use std::ops::Deref;
use std::sync::Arc;

use nemu_home::Home;

use crate::registration::ControllerSessions;
use crate::watches::CapabilityWatches;

/// What the Relay transport runs on: the Home, plus the cloud link and the
/// Relay-only state.
#[derive(Clone)]
pub struct RelayState {
    pub home: Home,
    pub convex_site_url: Option<String>,
    /// Registration and the Controller session with Convex (NEM-134).
    /// `None` without a Convex site URL.
    pub convex: Option<Arc<ControllerSessions>>,
    /// `NEMU_CONVEX_URL`: the Convex cloud URL, when it isn't derived from
    /// the site URL.
    pub convex_url_override: Option<String>,
    /// Live capability watches over Relay (NEM-132). Memory only.
    pub capability_watches: Arc<CapabilityWatches>,
}

impl RelayState {
    pub fn new(
        home: Home,
        convex_site_url: Option<String>,
        convex: Option<Arc<ControllerSessions>>,
        convex_url_override: Option<String>,
    ) -> Self {
        Self {
            home,
            convex_site_url,
            convex,
            convex_url_override,
            capability_watches: Arc::default(),
        }
    }
}

impl Deref for RelayState {
    type Target = Home;

    fn deref(&self) -> &Home {
        &self.home
    }
}
