mod adapter;
pub mod admission_journal;
pub(crate) mod contributor_breakdown;
mod current_state;
mod gauge_rollup;
mod history;
pub mod history_backup;
pub mod history_budget;
mod history_cache;
pub mod history_query;
mod history_retention;
pub mod home_calendar;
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
use service::Reconciled;
pub use service::{CapabilityService, CapabilityServiceError};
pub use types::*;

pub async fn register_adapter_manifest(
    home: &crate::Home,
    manifest: AdapterCapabilityManifest,
    received_at: chrono::DateTime<chrono::Utc>,
) -> Result<Vec<RegisteredCapability>, CapabilityServiceError> {
    let registered = home
        .capabilities
        .register_adapter_manifest(manifest, received_at)
        .await;
    if !matches!(registered, Ok(Reconciled { changed: false, .. })) {
        manifest_changed(home).await;
    }
    registered.map(|registered| registered.value)
}

pub async fn admit_adapter(
    home: &crate::Home,
    manifest: AdapterCapabilityManifest,
    report: AdapterObservationReport,
    received_at: chrono::DateTime<chrono::Utc>,
) -> Result<Admission, CapabilityServiceError> {
    let admission = home
        .capabilities
        .admit_adapter(manifest, report, received_at)
        .await;
    if !matches!(admission, Ok(Reconciled { changed: false, .. })) {
        manifest_changed(home).await;
    }
    admission.map(|admission| admission.value)
}

async fn manifest_changed(home: &crate::Home) {
    home_meter::designation_changed(home).await;
    home.cache.forget(crate::cache::Namespace::History).await;
}

pub async fn tombstone_device(
    home: &crate::Home,
    device: &DeviceIdentity,
    removed_at: chrono::DateTime<chrono::Utc>,
) -> Result<(), CapabilityServiceError> {
    let tombstoned = home.capabilities.tombstone_device(device, removed_at).await;
    home_meter::designation_changed(home).await;
    tombstoned
}

pub async fn sweep_history_budget(
    home: &crate::Home,
    now: chrono::DateTime<chrono::Utc>,
    already_running: bool,
) -> Result<bool, String> {
    let sweep = history_retention::sweep_budget(
        &home.db,
        home.capabilities.postgres_data_dir(),
        now,
        already_running,
    )
    .await?;
    if sweep.dropped {
        home.cache.forget(crate::cache::Namespace::History).await;
    }
    Ok(sweep.running)
}
