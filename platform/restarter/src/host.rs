use std::collections::BTreeMap;
use std::time::Duration;

use crate::service::Service;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reading {
    pub instance: Option<String>,
    pub answers: Answer,
}

pub trait Host: Send + Sync {
    fn read(&self, services: &[Service]) -> BTreeMap<Service, Reading>;
    fn restart(&self, service: Service, within: Duration) -> Result<(), String>;
    fn unix_time(&self) -> u64;
    fn uptime(&self) -> Duration;
    fn sleep(&self, duration: Duration);
}
