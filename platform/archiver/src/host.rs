
use std::path::Path;

use updater::{Clock, ContainerRuntime, CoreHealth};

use crate::database::Database;
use crate::stores::Adapter;

pub struct Host<'a> {
    pub controller_dir: &'a Path,
    pub runtime: &'a dyn ContainerRuntime,
    pub database: &'a dyn Database,
    pub health: &'a dyn CoreHealth,
    pub clock: &'a dyn Clock,
}

pub trait CoreLink {
    fn block_device_management(&mut self) -> Result<(), String>;
    fn pausing_adapter(&mut self, adapter: Adapter) -> Result<(), String>;
    fn resumed_adapter(&mut self, adapter: Adapter) -> Result<(), String>;
    fn sign_archive(&mut self, digest: &[u8; 32]) -> Result<[u8; 64], String>;
}
