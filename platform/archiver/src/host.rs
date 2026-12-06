//! What a backup or restore job runs against.

use std::path::Path;

use updater::{Clock, ContainerRuntime, CoreHealth};

use crate::database::Database;
use crate::stores::Adapter;

/// The Controller host: its directory, containers, database and Core.
pub struct Host<'a> {
    pub controller_dir: &'a Path,
    pub runtime: &'a dyn ContainerRuntime,
    pub database: &'a dyn Database,
    pub health: &'a dyn CoreHealth,
    pub clock: &'a dyn Clock,
}

/// What a backup tells Core while it runs. Core holds each state until the
/// backup ends, however it ends.
pub trait CoreLink {
    /// Core refuses commissioning, removing and renaming Devices.
    fn block_device_management(&mut self) -> Result<(), String>;
    /// Core queues Commands to the adapter, which is about to pause.
    fn pausing_adapter(&mut self, adapter: Adapter) -> Result<(), String>;
    /// The adapter runs again; Core sends what it queued.
    fn resumed_adapter(&mut self, adapter: Adapter) -> Result<(), String>;
    /// Signs the finished archive's digest with the Controller's identity
    /// key, which only Core holds (S5).
    fn sign_archive(&mut self, digest: &[u8; 32]) -> Result<[u8; 64], String>;
}
