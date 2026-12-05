//! Device state reports, as an adapter hands them to the Home.

use chrono::Utc;
use serde_json::{Value as JsonValue, json};
use tracing::warn;

use crate::commands;
use crate::devices::Device;
use crate::diagnostics::{self, DiagnosticKind, DiagnosticWrite};
use crate::events::DeviceEvent;
use crate::state::Home;

/// Records the state `device` reported: it confirms the Commands sent to the
/// Device, publishes a Device state change for each changed field, and tells
/// connected clients. A `retained` report is one the broker replayed, so it
/// confirms nothing.
pub async fn record_state(home: &Home, device: &Device, state: JsonValue, retained: bool) {
    let chain_depth = if retained {
        0
    } else {
        commands::confirm_device(home, device.id).await
    };
    home.state_cache
        .record(device.id, state.clone(), chain_depth);
    home.state_cache.set_online(device.id, true);
    home.registry.touch_last_seen(&home.db, device.id).await;

    if let Err(error) = diagnostics::record(
        &home.db,
        DiagnosticWrite {
            kind: DiagnosticKind::AdapterEvent,
            device_id: Some(device.id),
            payload: json!({ "state": state }),
            received_at: Utc::now(),
        },
    )
    .await
    {
        warn!(%error, "failed to record adapter diagnostic");
    }
    commands::resume_pending(home, device).await;

    home.emit(DeviceEvent::DeviceState {
        device_id: device.id.to_string(),
        state,
    });
}

#[cfg(test)]
#[path = "state_report_tests.rs"]
mod tests;
