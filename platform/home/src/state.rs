use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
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
    /// Each Command's final outcome once the ledger settles it.
    pub command_outcomes: broadcast::Sender<crate::commands::FinalCommandOutcome>,
    /// How long a Command may wait to be sent, such as while a backup holds
    /// its adapter paused: [`crate::ledger::dispatch_ttl`] outside tests.
    pub command_dispatch_window: chrono::Duration,
    pub health: Arc<HealthFlags>,
    pub system: Arc<crate::system::SystemMonitor>,
    pub identity: Arc<ControllerIdentity>,
    /// Verifies `nemu-pairing` Clerk tokens as Account proof (NEM-161). `None`
    /// without `NEMU_CLERK_ISSUER`; pairing then can't verify an Account.
    pub account_verifier: Option<Arc<crate::account_proof::AccountVerifier>>,
    pub updater: Arc<dyn UpdaterControl>,
    /// The host Archiver (ADR-0049).
    pub archiver: Arc<dyn crate::archiver_control::ArchiverControl>,
    /// What a running Home backup holds: the Device-management block and
    /// paused adapters. Memory only.
    pub backup_activity: Arc<crate::backup_activity::BackupActivity>,
    /// Whether the Controller clock can be trusted (ADR-0048), from the
    /// Updater's answers.
    pub trustworthy_time: Arc<crate::trustworthy_time::TrustworthyTime>,
    /// The Automation engine (NEM-417): its clock and trigger sources.
    pub automations: Arc<crate::automations::AutomationEngine>,
    /// The Canary Convex registration a channel switch joins and leaves
    /// (ADR-0045). Core hands it over once it has built its cloud link.
    pub canary_convex: Arc<crate::canary_convex::CanaryConvex>,
    /// The host Log reader (ADR-0042).
    pub service_log: Arc<dyn crate::service_log::ServiceLogReader>,
    /// One permit per live Service log tail (`service_log::MAX_TAILS`).
    pub service_log_tail_slots: Arc<Semaphore>,
    /// CPace pairing runs in progress (ADR-0037). Memory only.
    pub pairing_runs: Arc<crate::pairing::exchange::PairingRuns>,
    /// Access Clients whose access just ended, so what they hold open ends.
    pub revocations: Arc<crate::pairing::revocations::AccessClientRevocations>,
    /// Live Access Client approval events and their clock (NEM-166). The
    /// requests themselves are in PostgreSQL.
    pub approvals: Arc<crate::pairing::approvals::ApprovalHub>,
    /// The current Backup key generation, for Cloud backup (ADR-0050).
    pub backup_keys: Arc<crate::backup_key::BackupKeyGenerations>,
    /// The local backup being saved and the restore being uploaded. Memory
    /// only.
    pub home_backups: Arc<crate::home_backups::HomeBackups>,
    /// Cloud backup's link to Convex, and the Cloud backup or restore in
    /// progress (NEM-462). The schedule is in PostgreSQL.
    pub cloud_backups: Arc<crate::cloud_backups::CloudBackups>,
}

#[derive(Debug, Default)]
pub struct HealthFlags {
    pub(crate) mqtt_connected: AtomicBool,
    pub(crate) zigbee_online: AtomicBool,
    pub(crate) matter_online: AtomicBool,
    wifi_online: Reported,
    /// The Relay subscription is live. Unreported while no Relay is configured.
    relay_connected: Reported,
}

/// A flag its source has not set yet reads `None`, so a service with no
/// adapter or no configuration is left out rather than shown down.
#[derive(Debug, Default)]
struct Reported(AtomicU8);

impl Reported {
    const UP: u8 = 2;
    const DOWN: u8 = 1;

    fn set(&self, up: bool) {
        self.0
            .store(if up { Self::UP } else { Self::DOWN }, Ordering::Relaxed);
    }

    fn get(&self) -> Option<bool> {
        match self.0.load(Ordering::Relaxed) {
            Self::UP => Some(true),
            Self::DOWN => Some(false),
            _ => None,
        }
    }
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
        self.wifi_online.set(online);
    }

    /// `None` until a Wi-Fi Protocol adapter reports.
    pub fn wifi(&self) -> Option<bool> {
        self.wifi_online.get()
    }

    pub fn set_relay(&self, connected: bool) {
        self.relay_connected.set(connected);
    }

    /// `None` while no Relay is configured.
    pub fn relay_link(&self) -> Option<bool> {
        self.relay_connected.get()
    }
}

impl Home {
    pub fn emit(&self, event: DeviceEvent) {
        let _ = self.events.send(event);
    }

    /// Announces an Access Client's revocation, so what it holds open ends.
    pub(crate) fn drop_access_client(&self, access_client_id: uuid::Uuid) {
        self.revocations.announce(access_client_id);
    }
}
