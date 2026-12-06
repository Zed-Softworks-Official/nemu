use chrono::Utc;
use serde_json::Value as JsonValue;
use thiserror::Error;
use tracing::warn;
use uuid::Uuid;

use crate::db::models::Device;
use crate::devices::{device_protocol, device_topic_id};
use crate::ledger::{self, AdmitDecision, CommandOutcome, CommandRow};
use crate::state::Home;

pub const COMMAND_ID_HEADER: &str = "x-command-id";

#[derive(Debug, Error)]
pub enum CommandError {
    #[error("device not found")]
    DeviceNotFound,
    #[error("device is unavailable")]
    Unavailable,
    #[error("command was not confirmed")]
    Unconfirmed,
    #[error("command failed: {0}")]
    Failed(String),
    #[error("mqtt publish failed: {0}")]
    Mqtt(String),
    #[error("command id is invalid")]
    InvalidId,
    #[error("command ledger failed: {0}")]
    Store(String),
    #[error("the Home is in Maintenance mode for an Update or a restore")]
    Maintenance,
}

impl CommandError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::DeviceNotFound => "device_not_found",
            Self::Unavailable => "unavailable",
            Self::Unconfirmed => "unconfirmed",
            Self::Failed(code) => match code.as_str() {
                "dispatch_expired" => "dispatch_expired",
                "mqtt_error" => "mqtt_error",
                "unconfirmed" => "unconfirmed",
                _ => "failed",
            },
            Self::Mqtt(_) => "mqtt_error",
            Self::InvalidId => "invalid_command",
            Self::Store(_) => "internal_error",
            Self::Maintenance => "maintenance",
        }
    }

    pub fn to_error_body(&self) -> crate::events::ErrorBody {
        crate::events::ErrorBody {
            code: self.code().to_string(),
            message: self.to_string(),
            details: None,
        }
    }
}

/// A Command the ledger has settled: `confirmed`, `failed` (with the
/// `error_code` saying why, such as `dispatch_expired`) or `unconfirmed`.
/// A Command first confirmed can later be failed by its adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalCommandOutcome {
    pub command_id: String,
    pub device_id: Option<Uuid>,
    pub outcome: CommandOutcome,
    pub error_code: Option<String>,
}

pub(crate) fn device_available(present: bool, online: Option<bool>) -> bool {
    present && online == Some(true)
}

pub fn require_command_id(command_id: Option<&str>) -> Result<String, CommandError> {
    let Some(command_id) = command_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return Err(CommandError::InvalidId);
    };
    if ledger::valid_command_id(command_id) {
        Ok(command_id.to_string())
    } else {
        Err(CommandError::InvalidId)
    }
}

fn stored_result(row: CommandRow) -> Result<CommandOutcome, CommandError> {
    match row.outcome_kind() {
        Some(
            outcome @ (CommandOutcome::PendingDispatch
            | CommandOutcome::Accepted
            | CommandOutcome::Confirmed),
        ) => Ok(outcome),
        Some(CommandOutcome::Rejected) => match row.error_code.as_deref() {
            Some("device_not_found") => Err(CommandError::DeviceNotFound),
            _ => Err(CommandError::Unavailable),
        },
        Some(CommandOutcome::Unconfirmed) => Err(CommandError::Unconfirmed),
        Some(CommandOutcome::Failed) => Err(CommandError::Failed(
            row.error_code.unwrap_or_else(|| "failed".to_string()),
        )),
        None => Err(CommandError::Failed(row.outcome)),
    }
}

/// Single command executor used by HTTP, WebSocket, and Relay.
///
/// The Command id is admitted to the ledger before MQTT publication. A retry
/// returns the stored outcome and does not publish again.
/// New Commands are not admitted in Maintenance mode, which only an Update
/// or a Home restore holds. A Home backup does not.
/// A Command still inside its retention window is a retry, not a new admission.
pub(crate) fn admit_new_command(
    maintenance_mode: bool,
    retained_command: bool,
) -> Result<(), CommandError> {
    if maintenance_mode && !retained_command {
        Err(CommandError::Maintenance)
    } else {
        Ok(())
    }
}

/// `chain_depth` is how many Automation runs led to this Command (ADR-0047):
/// 0 for a person's direct control. The state report that confirms the
/// Command carries it on to the Device state changes.
pub async fn execute_set(
    state: &Home,
    command_id: &str,
    device_id: Uuid,
    payload: JsonValue,
    chain_depth: u8,
) -> Result<CommandOutcome, CommandError> {
    if !ledger::valid_command_id(command_id) {
        return Err(CommandError::InvalidId);
    }
    if state.updater.maintenance_mode() {
        let now = Utc::now();
        let retained = match ledger::get(&state.db, command_id.trim()).await {
            Ok(Some(row)) => row.retain_until > now,
            Ok(None) => false,
            Err(error) => return Err(CommandError::Store(error)),
        };
        admit_new_command(true, retained)?;
    }
    let now = Utc::now();
    let device = state.registry.get(device_id).await;
    let available = device_available(device.is_some(), state.state_cache.online_status(device_id));
    let decision = ledger::admit(
        &state.db,
        command_id,
        device.as_ref().map(|row| row.id),
        payload.clone(),
        available,
        chain_depth,
        ledger::Admitted {
            now,
            dispatch_window: state.command_dispatch_window,
        },
    )
    .await
    .map_err(CommandError::Store)?;

    let row = match decision {
        AdmitDecision::Stored(row) => return stored_result(row),
        AdmitDecision::Expired(row) => {
            announce(state, &row);
            return stored_result(row);
        }
        AdmitDecision::Dispatch(row) => row,
    };

    let Some(device) = device else {
        return stored_result(row);
    };
    publish_and_record(state, &device, &row).await
}

async fn publish_and_record(
    state: &Home,
    device: &Device,
    row: &CommandRow,
) -> Result<CommandOutcome, CommandError> {
    // A backup pauses an adapter while it copies its store (ADR-0049).
    let protocol = device_protocol(device);
    state
        .backup_activity
        .until_running(protocol, row.dispatch_expires_at)
        .await;
    if state.backup_activity.paused(protocol) {
        return expire(state, device, row).await;
    }
    let now = Utc::now();
    ledger::mark_accepted(&state.db, &row.command_id, now)
        .await
        .map_err(CommandError::Store)?;
    match state
        .commands
        .publish_set(
            protocol,
            device_topic_id(device),
            &row.payload,
            &row.command_id,
        )
        .await
    {
        Ok(()) => {
            if let Err(error) =
                ledger::note_published(&state.db, &row.command_id, row.dispatch_expires_at).await
            {
                warn!(%error, command_id = %row.command_id, "failed to record command publication");
            }
            Ok(CommandOutcome::Accepted)
        }
        Err(error) => {
            match ledger::mark_failed(&state.db, &row.command_id, "mqtt_error", Utc::now()).await {
                Ok(()) => {
                    let _ = state.command_outcomes.send(FinalCommandOutcome {
                        command_id: row.command_id.clone(),
                        device_id: Some(device.id),
                        outcome: CommandOutcome::Failed,
                        error_code: Some("mqtt_error".to_string()),
                    });
                }
                Err(store) => {
                    warn!(%store, command_id = %row.command_id, "failed to record command failure");
                }
            }
            Err(CommandError::Mqtt(error))
        }
    }
}

/// The adapter stayed paused past the Command's dispatch window.
async fn expire(
    state: &Home,
    device: &Device,
    row: &CommandRow,
) -> Result<CommandOutcome, CommandError> {
    const EXPIRED: &str = "dispatch_expired";
    match ledger::mark_failed(&state.db, &row.command_id, EXPIRED, Utc::now()).await {
        Ok(()) => {
            let _ = state.command_outcomes.send(FinalCommandOutcome {
                command_id: row.command_id.clone(),
                device_id: Some(device.id),
                outcome: CommandOutcome::Failed,
                error_code: Some(EXPIRED.to_string()),
            });
        }
        Err(store) => {
            warn!(%store, command_id = %row.command_id, "failed to record command expiry")
        }
    }
    Err(CommandError::Failed(EXPIRED.to_string()))
}

/// Confirms the Commands the Device had accepted. Returns the chain depth the
/// Device's new state inherits from them: the deepest one, or 0.
pub(crate) async fn confirm_device(state: &Home, device_id: Uuid) -> u8 {
    match ledger::confirm_accepted(&state.db, device_id, Utc::now()).await {
        Ok(confirmed) => {
            for row in &confirmed {
                announce(state, row);
            }
            confirmed
                .iter()
                .map(|row| u8::try_from(row.chain_depth).unwrap_or(u8::MAX))
                .max()
                .unwrap_or(0)
        }
        Err(error) => {
            warn!(%error, "failed to confirm commands");
            0
        }
    }
}

/// The adapter could not carry out a Command. Ends it as `failed` and tells
/// connected clients, so nobody waits for a confirmation that cannot come.
pub async fn fail_device_command(state: &Home, device_id: Uuid, command_id: &str) {
    match ledger::fail_from_adapter(&state.db, command_id, device_id, Utc::now()).await {
        Ok(Some(row)) => {
            announce(state, &row);
            state.emit(crate::events::DeviceEvent::CommandResult {
                request_id: command_id.to_string(),
                ok: false,
                outcome: Some(CommandOutcome::Failed.as_str().to_string()),
                error: Some(CommandError::Failed("failed".to_string()).to_error_body()),
            });
        }
        Ok(None) => {}
        Err(error) => warn!(%error, "failed to record command failure"),
    }
}

/// Ends Commands whose dispatch window or confirmation deadline has passed
/// by `now`, and forgets those past retention.
pub async fn sweep(state: &Home, now: chrono::DateTime<Utc>) -> Result<(), String> {
    for row in ledger::sweep(&state.db, now).await? {
        announce(state, &row);
    }
    Ok(())
}

/// Broadcasts the final outcome of a Command the ledger just settled.
fn announce(state: &Home, row: &CommandRow) {
    let Some(outcome) = row.outcome_kind() else {
        return;
    };
    let _ = state.command_outcomes.send(FinalCommandOutcome {
        command_id: row.command_id.clone(),
        device_id: row.device_id,
        outcome,
        error_code: row.error_code.clone(),
    });
}

/// Republish unexpired Commands that were admitted before a restart.
pub async fn resume_pending(state: &Home, device: &Device) {
    let pending = match ledger::claim_pending(&state.db, device.id, Utc::now()).await {
        Ok(rows) => rows,
        Err(error) => {
            warn!(%error, "failed to claim pending commands");
            return;
        }
    };
    for row in pending {
        if let Err(error) = publish_and_record(state, device, &row).await {
            warn!(%error, command_id = %row.command_id, "pending command was not dispatched");
        }
    }
}

#[cfg(test)]
#[path = "commands_tests.rs"]
mod outcome_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_keep_the_stored_outcome() {
        assert_eq!(CommandError::DeviceNotFound.code(), "device_not_found");
        assert_eq!(CommandError::Unavailable.code(), "unavailable");
        assert_eq!(CommandError::Unconfirmed.code(), "unconfirmed");
        assert_eq!(
            CommandError::Failed("dispatch_expired".into()).code(),
            "dispatch_expired"
        );
        assert!(!ledger::valid_command_id(""));
        assert!(ledger::valid_command_id("request-1"));
        assert!(device_available(true, Some(true)));
        assert!(!device_available(true, None));
        assert!(!device_available(true, Some(false)));
        assert!(!device_available(false, Some(true)));
        assert!(require_command_id(None).is_err());
        assert!(require_command_id(Some("  ")).is_err());
        assert_eq!(
            require_command_id(Some(" request-1 ")).unwrap(),
            "request-1"
        );
        assert!(admit_new_command(false, false).is_ok());
        assert_eq!(
            admit_new_command(true, false).unwrap_err().code(),
            "maintenance"
        );
        assert!(admit_new_command(true, true).is_ok());
        let pending = CommandRow {
            outcome: CommandOutcome::PendingDispatch.as_str().into(),
            ..sample_row()
        };
        let accepted = CommandRow {
            outcome: CommandOutcome::Accepted.as_str().into(),
            ..sample_row()
        };
        assert_eq!(
            stored_result(pending).unwrap(),
            CommandOutcome::PendingDispatch
        );
        assert_eq!(stored_result(accepted).unwrap(), CommandOutcome::Accepted);
    }

    fn sample_row() -> CommandRow {
        let now = Utc::now();
        CommandRow {
            command_id: "cmd-1".into(),
            device_id: None,
            payload: JsonValue::Null,
            outcome: CommandOutcome::Confirmed.as_str().into(),
            error_code: None,
            dispatch_expires_at: now,
            retain_until: now,
            claimed_at: None,
            created_at: now,
            updated_at: now,
            chain_depth: 0,
        }
    }
}
