//! The Home's domain (ADR-0038): its operations, the caller identity, and
//! the domain errors. Every transport (`nemu-api`, `nemu-relay`,
//! `nemu-mqtt`) calls into this crate and none of them into each other, so
//! an operation behaves the same over LAN and Relay (ADR-0023).
//!
//! This crate reports only through `tracing`; the binary installs the
//! subscriber.

pub mod access;
pub mod access_clients;
pub mod account_proof;
pub mod archiver_control;
pub mod audit;
pub mod automations;
pub mod backup_activity;
pub mod backup_key;
pub mod caller;
pub mod canary_convex;
pub mod capabilities;
pub mod cloud_backups;
pub mod command_publisher;
pub mod commands;
pub mod commissioning;
pub mod commissioning_progress;
pub mod config;
pub mod crypto;
mod db_conn;
pub mod devices;
pub mod diagnostics;
mod error;
pub mod events;
pub mod health;
pub mod health_trend;
pub mod home_backups;
pub mod home_location;
pub mod home_timezone;
pub mod identity;
pub mod ledger;
pub mod members;
pub mod pairing;
pub mod relay_crypto;
pub mod relay_requests;
pub mod service_log;
pub mod session;
pub mod setup;
mod state;
pub mod system;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
pub mod trustworthy_time;
pub mod updater_control;
pub mod updates;

/// The schema and models, under the path domain code has always used. Not
/// re-exported: transports reach the database only through this crate.
use nemu_db as db;

pub use caller::AuthenticatedClient;
pub use command_publisher::CommandPublisher;
pub use error::{Error, ErrorKind, Result};
pub use state::{DbPool, HealthFlags, Home};
