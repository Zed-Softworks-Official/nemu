//! Automations (ADR-0021): rules the Controller runs on its own.

pub mod model;
pub mod schedule;
pub(crate) mod store;
mod validate;

pub use store::{
    NotRestored, RestoredAutomations, create_for_client, delete_for_client, get_for_client,
    list_for_client, set_enabled_for_client, update_for_client,
};
pub use validate::{MAX_ACTIONS, MAX_AUTOMATIONS, MAX_CONDITIONS, MAX_TRIGGERS};
