mod adapter;
pub mod admission_journal;
pub(crate) mod contributor_breakdown;
mod current_state;
mod gauge_rollup;
mod history;
pub mod history_backup;
pub mod history_budget;
pub mod history_query;
mod history_retention;
mod home_calendar;
pub use home_calendar::TimezonePeriod;
pub mod home_meter;
mod meter_epoch;
mod persistence;
mod service;
mod types;

pub use adapter::{
    AdapterCapabilityManifest, AdapterEnvelopeError, AdapterObservation, AdapterObservationReport,
    Admission, registration_message, resolve_adapter_report,
};

pub use current_state::CurrentState;
pub(crate) use persistence::{CapabilityRepository, CapabilityStoreError};
pub use service::{CapabilityService, CapabilityServiceError};
pub use types::*;

pub async fn sweep_history_budget(
    home: &crate::Home,
    now: chrono::DateTime<chrono::Utc>,
    already_running: bool,
) -> Result<bool, String> {
    history_retention::sweep_budget(
        &home.db,
        home.capabilities.postgres_data_dir(),
        now,
        already_running,
    )
    .await
}
