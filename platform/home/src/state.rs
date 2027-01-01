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

#[derive(Clone)]
pub struct Home {
    pub db: DbPool,
    pub history_query_pool: DbPool,
    pub history_query_slots: Arc<Semaphore>,
    pub history_cursors: Arc<Mutex<crate::capabilities::history_query::HistoryCursorStore>>,
    pub registry: Arc<DeviceRegistry>,
    pub state_cache: Arc<StateCache>,
    pub capabilities: Arc<CapabilityService>,
    pub commands: Arc<dyn CommandPublisher>,
    pub events: broadcast::Sender<DeviceEvent>,
    pub command_outcomes: broadcast::Sender<crate::commands::FinalCommandOutcome>,
    pub command_dispatch_window: chrono::Duration,
    pub health: Arc<HealthFlags>,
    pub system: Arc<crate::system::SystemMonitor>,
    pub identity: Arc<ControllerIdentity>,
    pub account_verifier: Option<Arc<crate::account_proof::AccountVerifier>>,
    pub updater: Arc<dyn UpdaterControl>,
    pub archiver: Arc<dyn crate::archiver_control::ArchiverControl>,
    pub restarter: Arc<dyn crate::restarter_control::RestarterControl>,
    pub controller_network: Arc<dyn crate::controller_network::ControllerNetwork>,
    pub controller_wifi: Arc<crate::controller_network::ControllerWifi>,
    pub backup_activity: Arc<crate::backup_activity::BackupActivity>,
    pub trustworthy_time: Arc<crate::trustworthy_time::TrustworthyTime>,
    pub automations: Arc<crate::automations::AutomationEngine>,
    pub canary_convex: Arc<crate::canary_convex::CanaryConvex>,
    pub service_log: Arc<dyn crate::service_log::ServiceLogReader>,
    pub service_log_tail_slots: Arc<Semaphore>,
    pub pairing_runs: Arc<crate::pairing::exchange::PairingRuns>,
    pub revocations: Arc<crate::pairing::revocations::AccessClientRevocations>,
    pub approvals: Arc<crate::pairing::approvals::ApprovalHub>,
    pub backup_keys: Arc<crate::backup_key::BackupKeyGenerations>,
    pub home_backups: Arc<crate::home_backups::HomeBackups>,
    pub cloud_backups: Arc<crate::cloud_backups::CloudBackups>,
    pub cache: Arc<crate::cache::Cache>,
}

#[derive(Debug, Default)]
pub struct HealthFlags {
    pub(crate) mqtt_connected: AtomicBool,
    pub(crate) zigbee_online: AtomicBool,
    pub(crate) matter_online: AtomicBool,
    pub adding: crate::devices_being_added::DevicesBeingAdded,
    wifi_online: Reported,
    relay_connected: Reported,
}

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

    pub fn wifi(&self) -> Option<bool> {
        self.wifi_online.get()
    }

    pub fn set_relay(&self, connected: bool) {
        self.relay_connected.set(connected);
    }

    pub fn relay_link(&self) -> Option<bool> {
        self.relay_connected.get()
    }
}

impl Home {
    pub fn emit(&self, event: DeviceEvent) {
        let _ = self.events.send(event);
    }

    pub(crate) fn drop_access_client(&self, access_client_id: uuid::Uuid) {
        self.revocations.announce(access_client_id);
    }
}
