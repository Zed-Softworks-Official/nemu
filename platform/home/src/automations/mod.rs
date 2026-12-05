//! Automations (ADR-0021): rules the Controller runs on its own.

pub mod attention;
pub mod conditions;
pub mod engine;
pub mod model;
pub(crate) mod needs_attention;
pub mod runs;
pub mod schedule;
mod state_triggers;
pub(crate) mod store;
mod time_triggers;
mod validate;

pub use attention::attention_for_client;
pub use engine::{AutomationEngine, spawn};
pub use runs::{list_runs_for_client, run_now_for_client, sweep_runs};

pub use store::{
    NotRestored, RestoredAutomations, create_for_client, delete_for_client, get_for_client,
    list_for_client, set_enabled_for_client, update_for_client,
};
pub use validate::{MAX_ACTIONS, MAX_AUTOMATIONS, MAX_CONDITIONS, MAX_TRIGGERS};
