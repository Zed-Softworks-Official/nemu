use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::{Semaphore, broadcast};

use crate::capabilities::CapabilityService;
use crate::command_publisher::CommandPublisher;
use crate::devices::{DeviceRegistry, StateCache};
use crate::events::DeviceEvent;
use crate::identity::ControllerIdentity;
use crate::updater_control::UpdaterControl;

pub use nemu_db::DbPool;

/// The Home's domain services. Every transport holds one and passes it to
/// the operations it runs; transport-only state stays in the transport.
#[derive(Clone)]
pub struct Home {
    pub db: DbPool,
    /// History reads. Separate from `db` (control and identity) and from the
    /// admission pool inside `CapabilityService`.
    pub history_query_pool: DbPool,
    pub history_query_slots: Arc<Semaphore>,
    /// Short-lived History cursors. Core memory only; never written to Convex.
    /// WebSocket and Relay share them, so a cursor opened on one continues on
    /// the other.
    pub history_cursors: Arc<Mutex<crate::capabilities::history_query::HistoryCursorStore>>,
    pub registry: Arc<DeviceRegistry>,
    pub state_cache: Arc<StateCache>,
    pub capabilities: Arc<CapabilityService>,
    /// Sends Commands and bridge requests to the adapters (`nemu-mqtt`).
    pub commands: Arc<dyn CommandPublisher>,
    pub events: broadcast::Sender<DeviceEvent>,
    pub health: Arc<HealthFlags>,
    pub system: Arc<crate::system::SystemMonitor>,
    pub identity: Arc<ControllerIdentity>,
    /// Verifies `nemu-pairing` Clerk tokens as Account proof (NEM-161). `None`
    /// without `NEMU_CLERK_ISSUER`; pairing then can't verify an Account.
    pub account_verifier: Option<Arc<crate::account_proof::AccountVerifier>>,
    pub updater: Arc<dyn UpdaterControl>,
    /// CPace pairing runs in progress (ADR-0037). Memory only.
    pub pairing_runs: Arc<crate::pairing::exchange::PairingRuns>,
    /// Local sessions and their challenges. Memory only.
    pub local_sessions: Arc<crate::pairing::local_sessions::LocalSessions>,
    /// Live Access Client approval events and their clock (NEM-166). The
    /// requests themselves are in PostgreSQL.
    pub approvals: Arc<crate::pairing::approvals::ApprovalHub>,
}

#[derive(Debug, Default)]
pub struct HealthFlags {
    pub(crate) mqtt_connected: AtomicBool,
    pub(crate) zigbee_online: AtomicBool,
    pub(crate) matter_online: AtomicBool,
    pub(crate) wifi_online: AtomicBool,
    /// The Relay subscription is live.
    pub(crate) relay_connected: AtomicBool,
}

impl HealthFlags {
    pub fn set_mqtt(&self, connected: bool) {
        self.mqtt_connected.store(connected, Ordering::Relaxed);
    }

    pub fn set_bridge(&self, protocol: crate::devices::Protocol, online: bool) {
        match protocol {
            crate::devices::Protocol::Zigbee => self.zigbee_online.store(online, Ordering::Relaxed),
            crate::devices::Protocol::Matter => self.matter_online.store(online, Ordering::Relaxed),
        }
    }

    pub fn mqtt(&self) -> bool {
        self.mqtt_connected.load(Ordering::Relaxed)
    }

    pub fn zigbee(&self) -> bool {
        self.zigbee_online.load(Ordering::Relaxed)
    }

    pub fn matter(&self) -> bool {
        self.matter_online.load(Ordering::Relaxed)
    }

    pub fn set_wifi(&self, online: bool) {
        self.wifi_online.store(online, Ordering::Relaxed);
    }

    pub fn wifi(&self) -> bool {
        self.wifi_online.load(Ordering::Relaxed)
    }

    pub fn set_relay(&self, connected: bool) {
        self.relay_connected.store(connected, Ordering::Relaxed);
    }

    pub fn relay(&self) -> bool {
        self.relay_connected.load(Ordering::Relaxed)
    }
}

impl Home {
    pub fn emit(&self, event: DeviceEvent) {
        let _ = self.events.send(event);
    }
}
