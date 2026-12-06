//! The Controller requests a sealed request can carry, on any path, and
//! running them.
//!
//! A request's plaintext is one action as JSON (`{"type": ...}`); the reply's
//! plaintext is one message in the same shape LAN callers get (ADR-0023).

use serde::de::value::StrDeserializer;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use uuid::Uuid;

use nemu_home::Error;
use nemu_home::access::{leave_home, revoke_current};
use nemu_home::access_clients::{list_household_access_clients, revoke_household_access_client};
use nemu_home::automations;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::cloud_backups;
use nemu_home::commands::execute_set;
use nemu_home::events::DeviceEvent;
use nemu_home::home_backups;
use nemu_home::members::{invite_member, list_household_members, remove_member};
use nemu_home::pairing::approvals::{
    Decision, decide_access_client_approval, list_access_client_approvals,
};
use nemu_home::pairing::channel_handoff::{ChannelHandoff, approve_channel_handoff};
use nemu_home::relay_crypto::envelope::{RequestHeader, RequestKeys};
use nemu_home::service_log::ServiceLogSnapshot;
use nemu_home::setup::{self, load_rooms};
use nemu_protocol::{DecisionBody, relay_error};

use crate::handler::RequestPath;
use crate::state::RelayState;

/// The domain [`Decision`] a wire [`DecisionBody`] names.
fn into_decision(body: DecisionBody) -> Decision {
    match body {
        DecisionBody::Approve => Decision::Approve,
        DecisionBody::Deny => Decision::Deny,
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum ControllerRequest {
    #[serde(rename = "command")]
    Command {
        #[serde(rename = "deviceId")]
        device_id: String,
        payload: JsonValue,
    },
    #[serde(rename = "getRooms")]
    GetRooms,
    #[serde(rename = "getDevices")]
    GetDevices,
    #[serde(rename = "listMembers")]
    ListMembers,
    #[serde(rename = "inviteMember")]
    InviteMember { email: String },
    #[serde(rename = "removeMember")]
    RemoveMember {
        #[serde(rename = "memberId")]
        member_id: String,
    },
    /// Owner-only.
    #[serde(rename = "setMemberRole")]
    SetMemberRole {
        #[serde(rename = "memberId")]
        member_id: String,
        role: String,
    },
    #[serde(rename = "listAccessClients")]
    ListAccessClients,
    #[serde(rename = "revokeAccessClient")]
    RevokeAccessClient {
        #[serde(rename = "accessClientId")]
        access_client_id: String,
    },
    /// Access Client approval (ADR-0039): approvers list and decide over
    /// Relay. Pairing itself is LAN-only.
    #[serde(rename = "listAccessClientApprovals")]
    ListAccessClientApprovals,
    #[serde(rename = "decideAccessClientApproval")]
    DecideAccessClientApproval {
        #[serde(rename = "approvalId")]
        approval_id: String,
        decision: DecisionBody,
    },
    /// Channel handoff (ADR-0046): pairs the other channel's dashboard for
    /// the caller's own Membership, on a Local link or over the Relay.
    #[serde(rename = "approveChannelHandoff")]
    ApproveChannelHandoff {
        #[serde(flatten)]
        handoff: ChannelHandoff,
    },
    #[serde(rename = "revokeCurrent")]
    RevokeCurrent,
    #[serde(rename = "leaveHome")]
    LeaveHome,
    #[serde(rename = "getCapabilitySnapshot")]
    GetCapabilitySnapshot,
    #[serde(rename = "watchCapabilityChanges")]
    WatchCapabilityChanges {
        /// The requestId of the watch this one renews, which it replaces.
        #[serde(default)]
        renews: Option<String>,
    },
    #[serde(rename = "historyQuery")]
    HistoryQuery {
        #[serde(flatten)]
        query: nemu_home::capabilities::history_query::HistoryQueryRequest,
    },
    #[serde(rename = "designateHomeMeter")]
    DesignateHomeMeter {
        #[serde(flatten)]
        selection: nemu_home::capabilities::home_meter::DesignationSelection,
    },
    #[serde(rename = "getHomeMeterDesignation")]
    GetHomeMeterDesignation,
    #[serde(rename = "exportHistoryBackup")]
    ExportHistoryBackup,
    #[serde(rename = "importHistoryBackup")]
    ImportHistoryBackup { archive: String },
    #[serde(rename = "releaseStatus")]
    ReleaseStatus,
    #[serde(rename = "localReleaseStatus")]
    LocalReleaseStatus,
    #[serde(rename = "installRelease")]
    InstallRelease {
        /// The Release the Owner confirmed. Absent from older clients.
        #[serde(rename = "platformVersion", default)]
        platform_version: Option<String>,
    },
    #[serde(rename = "rollbackRelease")]
    RollbackRelease,
    #[serde(rename = "switchReleaseChannel")]
    SwitchReleaseChannel { channel: String },
    #[serde(rename = "renameDevice")]
    RenameDevice {
        #[serde(rename = "deviceId")]
        device_id: String,
        name: String,
    },
    #[serde(rename = "assignRoom")]
    AssignRoom {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "componentId", default)]
        component_id: Option<String>,
        /// Required; `null` clears the Room.
        #[serde(
            rename = "roomId",
            deserialize_with = "nemu_protocol::required_nullable"
        )]
        room_id: Option<String>,
    },
    #[serde(rename = "getDevice")]
    GetDevice {
        #[serde(rename = "deviceId")]
        device_id: String,
    },
    #[serde(rename = "patchDevice")]
    PatchDevice {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(flatten)]
        patch: setup::DevicePatch,
    },
    /// Renames one outlet of a Matter power strip.
    #[serde(rename = "patchOutlet")]
    PatchOutlet {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "outletId")]
        outlet_id: String,
        name: String,
    },
    #[serde(rename = "removeDevice")]
    RemoveDevice {
        #[serde(rename = "deviceId")]
        device_id: String,
    },
    #[serde(rename = "createRoom")]
    CreateRoom {
        name: String,
        #[serde(rename = "sortOrder", default)]
        sort_order: Option<i32>,
    },
    #[serde(rename = "updateRoom")]
    UpdateRoom {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(rename = "sortOrder", default)]
        sort_order: Option<i32>,
    },
    #[serde(rename = "deleteRoom")]
    DeleteRoom {
        #[serde(rename = "roomId")]
        room_id: String,
        /// Required; `null` moves the Room's contents to No Room.
        #[serde(
            rename = "destinationRoomId",
            deserialize_with = "nemu_protocol::required_nullable"
        )]
        destination_room_id: Option<String>,
    },
    /// Carries no pairing code or Wi-Fi details, so a commissioning started
    /// over LAN can still be stopped after the client moves to Relay.
    #[serde(rename = "cancelMatterCommission")]
    CancelMatterCommission,
    /// [`LocalLinkOnly`]: carries a pairing code and Wi-Fi credentials.
    #[serde(rename = "commissionMatter")]
    CommissionMatter {
        #[serde(flatten)]
        request: nemu_home::commissioning::CommissionRequest,
    },
    /// [`LocalLinkOnly`]
    #[serde(rename = "getMatterWifi")]
    GetMatterWifi,
    /// [`LocalLinkOnly`]: carries Wi-Fi credentials.
    #[serde(rename = "saveMatterWifi")]
    SaveMatterWifi {
        #[serde(rename = "wifiSsid")]
        wifi_ssid: String,
        #[serde(rename = "wifiPassword")]
        wifi_password: String,
    },
    #[serde(rename = "permitJoin")]
    PermitJoin {
        #[serde(default)]
        seconds: Option<u32>,
    },
    #[serde(rename = "getSession")]
    GetSession,
    #[serde(rename = "getSystemStatus")]
    GetSystemStatus,
    #[serde(rename = "getHealthTrend")]
    GetHealthTrend {
        #[serde(default)]
        since: Option<chrono::DateTime<chrono::Utc>>,
    },
    #[serde(rename = "getServiceLog")]
    GetServiceLog {
        #[serde(flatten)]
        request: nemu_home::service_log::ServiceLogRequest,
    },
    /// [`LocalLinkOnly`]: its lines are pushes down the link.
    #[serde(rename = "tailServiceLog")]
    TailServiceLog {
        #[serde(flatten)]
        request: nemu_home::service_log::ServiceLogRequest,
    },
    /// Ends the tail started by the request `requestId` names.
    #[serde(rename = "endServiceLogTail")]
    EndServiceLogTail {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    /// [`LocalLinkOnly`]: a browser's offer for a link to the Updater.
    #[serde(rename = "openUpdaterLink")]
    OpenUpdaterLink { offer: String },
    #[serde(rename = "getHomeTimezone")]
    GetHomeTimezone,
    /// Owner-only.
    #[serde(rename = "setHomeTimezone")]
    SetHomeTimezone { timezone: String },
    #[serde(rename = "getHomeLocation")]
    GetHomeLocation,
    /// Owner-only. Core rounds the coordinates before storing them.
    #[serde(rename = "setHomeLocation")]
    SetHomeLocation { latitude: f64, longitude: f64 },
    /// Owner-only.
    #[serde(rename = "clearHomeLocation")]
    ClearHomeLocation,
    #[serde(rename = "listDeviceStateFields")]
    ListDeviceStateFields,
    #[serde(rename = "listAutomations")]
    ListAutomations,
    #[serde(rename = "getAutomation")]
    GetAutomation {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
    },
    #[serde(rename = "createAutomation")]
    CreateAutomation {
        automation: nemu_home::automations::model::AutomationInput,
    },
    #[serde(rename = "updateAutomation")]
    UpdateAutomation {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
        automation: nemu_home::automations::model::AutomationInput,
    },
    #[serde(rename = "deleteAutomation")]
    DeleteAutomation {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
    },
    #[serde(rename = "setAutomationEnabled")]
    SetAutomationEnabled {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
        enabled: bool,
    },
    #[serde(rename = "runAutomationNow")]
    RunAutomationNow {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
    },
    #[serde(rename = "listAutomationRuns")]
    ListAutomationRuns {
        #[serde(rename = "automationId")]
        automation_id: Uuid,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<automations::runs::RunsPageLimit>,
    },
    #[serde(rename = "getAutomationAttention")]
    GetAutomationAttention,
    /// Owner-only, on a Local link or over the Relay: Relay envelopes are
    /// sealed end to end, so the Backup key never reaches Convex
    /// (ADR-0050).
    #[serde(rename = "getBackupKey")]
    GetBackupKey,
    /// [`LocalLinkOnly`], Owner-only: its reply carries the new Recovery
    /// Key, which is never stored ([`ControllerRequest::outcome_to_store`]).
    #[serde(rename = "replaceRecoveryKey")]
    ReplaceRecoveryKey,
    /// Owner-only: the records of local Home backups (NEM-146).
    #[serde(rename = "listBackups")]
    ListBackups,
    /// Owner-only. The file stays wherever the Owner saved it.
    #[serde(rename = "deleteLocalBackup")]
    DeleteLocalBackup {
        #[serde(rename = "backupId")]
        backup_id: String,
    },
    /// [`LocalLinkOnly`], Owner-only: starts a local Home backup for this
    /// Access Client to read.
    #[serde(rename = "saveLocalBackup")]
    SaveLocalBackup,
    /// [`LocalLinkOnly`], Owner-only: one piece of the local backup.
    #[serde(rename = "readLocalBackup")]
    ReadLocalBackup {
        #[serde(rename = "downloadId")]
        download_id: String,
        offset: u64,
    },
    /// [`LocalLinkOnly`], Owner-only, confirmed: starts restoring a backup
    /// file onto this Controller, with a key when it holds none for it.
    #[serde(rename = "beginRestore")]
    BeginRestore {
        #[serde(default)]
        confirm: bool,
        /// The Owner confirms the Controller a backup of another came from
        /// is retired (NEM-147).
        #[serde(default, rename = "previousControllerRetired")]
        previous_controller_retired: bool,
        #[serde(flatten)]
        key: nemu_home::home_backups::RestoreKey,
    },
    /// [`LocalLinkOnly`], Owner-only: one piece of the file being restored.
    #[serde(rename = "uploadRestorePiece")]
    UploadRestorePiece {
        #[serde(rename = "uploadId")]
        upload_id: String,
        offset: u64,
        data: String,
        #[serde(default)]
        last: bool,
    },
    /// Owner-only: how the last restore ended, read once Core is back.
    #[serde(rename = "getRestoreOutcome")]
    GetRestoreOutcome,
    /// Owner-only: Cloud backup's settings, Last backup status and what
    /// Convex says of the Home's Plan and backups (NEM-462).
    #[serde(rename = "getCloudBackupStatus")]
    GetCloudBackupStatus,
    /// Owner-only. Off deletes the Home's Cloud backups.
    #[serde(rename = "setCloudBackup")]
    SetCloudBackup { on: bool },
    /// Owner-only: `HH:MM` in the Home timezone.
    #[serde(rename = "setCloudBackupTime")]
    SetCloudBackupTime { time: String },
    /// Owner-only: takes a Cloud backup now.
    #[serde(rename = "backUpNow")]
    BackUpNow,
    /// [`LocalLinkOnly`], Owner-only, confirmed: restores a Cloud backup
    /// onto this Controller from a download grant Convex made for it.
    #[serde(rename = "restoreCloudBackup")]
    RestoreCloudBackup {
        #[serde(default)]
        confirm: bool,
        /// The Owner confirms the Controller a backup of another came from
        /// is retired (NEM-147).
        #[serde(default, rename = "previousControllerRetired")]
        previous_controller_retired: bool,
        #[serde(rename = "downloadUrl")]
        download_url: String,
        #[serde(flatten)]
        key: nemu_home::home_backups::RestoreKey,
    },
    /// Owner-only: a Cloud backup restore before the Archiver takes it.
    #[serde(rename = "getCloudRestoreProgress")]
    GetCloudRestoreProgress,
}

impl ControllerRequest {
    /// Reads change nothing and store no outcome. Every other action is a
    /// write: its outcome is stored, and a retry gets it back.
    pub(crate) fn is_read(&self) -> bool {
        matches!(
            self,
            ControllerRequest::GetDevices
                | ControllerRequest::GetRooms
                | ControllerRequest::ListMembers
                | ControllerRequest::ListAccessClients
                | ControllerRequest::ListAccessClientApprovals
                | ControllerRequest::GetCapabilitySnapshot
                | ControllerRequest::WatchCapabilityChanges { .. }
                | ControllerRequest::HistoryQuery { .. }
                | ControllerRequest::GetHomeMeterDesignation
                | ControllerRequest::ExportHistoryBackup
                | ControllerRequest::ReleaseStatus
                | ControllerRequest::LocalReleaseStatus
                | ControllerRequest::GetSession
                | ControllerRequest::GetSystemStatus
                | ControllerRequest::GetHealthTrend { .. }
                | ControllerRequest::GetServiceLog { .. }
                | ControllerRequest::GetMatterWifi
                | ControllerRequest::GetDevice { .. }
                | ControllerRequest::TailServiceLog { .. }
                | ControllerRequest::EndServiceLogTail { .. }
                | ControllerRequest::OpenUpdaterLink { .. }
                | ControllerRequest::GetHomeTimezone
                | ControllerRequest::GetHomeLocation
                | ControllerRequest::ListDeviceStateFields
                | ControllerRequest::ListAutomations
                | ControllerRequest::GetAutomation { .. }
                | ControllerRequest::ListAutomationRuns { .. }
                | ControllerRequest::GetAutomationAttention
                | ControllerRequest::GetBackupKey
                | ControllerRequest::ListBackups
                | ControllerRequest::GetRestoreOutcome
                | ControllerRequest::GetCloudBackupStatus
                | ControllerRequest::GetCloudRestoreProgress
                // Pieces are megabytes and answer to their offset: a retry
                // of one gets the same piece, or changes nothing, so no
                // outcome is stored for them.
                | ControllerRequest::ReadLocalBackup { .. }
                | ControllerRequest::UploadRestorePiece { .. }
        )
    }

    pub(crate) fn is_command(&self) -> bool {
        matches!(self, ControllerRequest::Command { .. })
    }

    /// What a retry of this write gets back. A new Recovery Key is shown
    /// once: its reply is never written down, so a retry learns only that
    /// it was sent.
    pub(crate) fn outcome_to_store(is_recovery_key: bool, reply: &JsonValue) -> JsonValue {
        if is_recovery_key && reply["type"] == "recoveryKey" {
            return error_message(
                RECOVERY_KEY_NOT_RESENT,
                "The new Recovery Key was shown once and isn't sent again. If you didn't see it, replace the Recovery Key again.",
            );
        }
        reply.clone()
    }
}

/// A retried `replaceRecoveryKey` whose new Recovery Key was already sent.
pub(crate) const RECOVERY_KEY_NOT_RESENT: &str = "recovery_key_not_resent";

/// Why a decrypted request could not become an action (ADR-0016).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ActionRejection {
    /// This Controller does not know the requested action.
    UnsupportedAction { action: String },
    /// A [`LocalLinkOnly`] action that arrived over the Relay.
    NeedsLocalLink(LocalLinkOnly),
    /// A known action arrived in a shape this Controller cannot read.
    ProtocolMismatch { detail: String },
    /// Not a JSON action at all. Carries no detail, because a parse error
    /// can quote the plaintext.
    Unreadable,
}

/// Actions the Controller runs only for a request that arrived on a Local
/// link. The rule is checked on the action's type before its contents are
/// parsed, so a refusal never reads or quotes them.
///
/// Matter commissioning and Matter Wi-Fi carry pairing codes and Wi-Fi
/// credentials: ADR-0034's interim limit stands until NEM-98 lifts it, and
/// clients refuse to send them over the Relay. A Service log tail streams
/// (ADR-0042). An Updater link is set up only while the browser has a Local
/// link to Core (ADR-0044). A Presence check that gains a request belongs
/// here too.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocalLinkOnly {
    CommissionMatter,
    GetMatterWifi,
    SaveMatterWifi,
    TailServiceLog,
    OpenUpdaterLink,
    ReplaceRecoveryKey,
    SaveLocalBackup,
    ReadLocalBackup,
    BeginRestore,
    UploadRestorePiece,
    RestoreCloudBackup,
}

impl LocalLinkOnly {
    /// The Local-link-only action named `action`: each variant's name is
    /// its action, as in [`ControllerRequest`].
    fn of(action: &str) -> Option<Self> {
        Self::deserialize(StrDeserializer::<serde::de::value::Error>::new(action)).ok()
    }

    fn action(self) -> String {
        serde_json::to_value(self)
            .ok()
            .and_then(|name| name.as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    /// The refusal of this action over the Relay. Clients read these codes,
    /// so each keeps the one it had before Local links.
    fn refusal(self) -> JsonValue {
        match self {
            Self::TailServiceLog => error_message(
                relay_error::TAIL_NEEDS_LAN,
                "Live tail needs the Home network. Over Relay, read a Service log snapshot.",
            ),
            Self::OpenUpdaterLink => error_message(
                relay_error::UNSUPPORTED_ACTION,
                "The Updater link needs a Local link to the Controller.",
            ),
            Self::ReplaceRecoveryKey => error_message(
                relay_error::UNSUPPORTED_ACTION,
                "Replacing the Recovery Key needs this device on the Home network.",
            ),
            Self::SaveLocalBackup | Self::ReadLocalBackup => error_message(
                relay_error::UNSUPPORTED_ACTION,
                "Saving a local backup needs this device on the Home network.",
            ),
            Self::BeginRestore | Self::UploadRestorePiece | Self::RestoreCloudBackup => {
                error_message(
                    relay_error::UNSUPPORTED_ACTION,
                    "Restoring a Home needs this device on the Home network.",
                )
            }
            Self::CommissionMatter | Self::GetMatterWifi | Self::SaveMatterWifi => error_message(
                relay_error::UNSUPPORTED_ACTION,
                &format!(
                    "{:?} is not available over Relay. It needs this phone on the Home network.",
                    self.action()
                ),
            ),
        }
    }
}

pub(crate) fn parse_action(
    plaintext: &[u8],
    path: RequestPath,
) -> Result<ControllerRequest, ActionRejection> {
    let raw: JsonValue =
        serde_json::from_slice(plaintext).map_err(|_| ActionRejection::Unreadable)?;
    let Some(action) = raw
        .get("type")
        .and_then(JsonValue::as_str)
        .map(str::to_string)
    else {
        return Err(ActionRejection::Unreadable);
    };
    if path.is_relay()
        && let Some(local_only) = LocalLinkOnly::of(&action)
    {
        return Err(ActionRejection::NeedsLocalLink(local_only));
    }
    serde_json::from_value::<ControllerRequest>(raw).map_err(|error| {
        if error
            .to_string()
            .starts_with(&format!("unknown variant `{action}`"))
        {
            ActionRejection::UnsupportedAction { action }
        } else {
            ActionRejection::ProtocolMismatch {
                detail: error.to_string(),
            }
        }
    })
}

/// The error answering a refused action.
pub(crate) fn rejection_reply(rejection: &ActionRejection) -> JsonValue {
    match rejection {
        ActionRejection::UnsupportedAction { action } => error_message(
            relay_error::UNSUPPORTED_ACTION,
            &format!("This Controller does not support {action:?}. Update the Controller."),
        ),
        ActionRejection::NeedsLocalLink(action) => action.refusal(),
        ActionRejection::ProtocolMismatch { detail } => error_message(
            relay_error::PROTOCOL_MISMATCH,
            &format!("This Controller cannot read the request: {detail}"),
        ),
        ActionRejection::Unreadable => error_message(
            relay_error::PROTOCOL_MISMATCH,
            "This Controller cannot read the request.",
        ),
    }
}

/// Runs `action` for `auth` and returns the reply message. A Command is
/// admitted to the Command ledger under `command_ledger_id`.
pub(crate) async fn dispatch(
    state: &RelayState,
    auth: &AuthenticatedClient,
    path: RequestPath,
    request: (&RequestHeader, &RequestKeys),
    command_ledger_id: &str,
    action: ControllerRequest,
) -> JsonValue {
    let (header, keys) = request;
    let request_id = header.request_id.as_str();
    match action {
        ControllerRequest::GetDevices => {
            let devices = state.home.registry.list().await;
            let mut resources = Vec::with_capacity(devices.len());
            for device in devices {
                resources.push(state.home.registry.to_resource(&state.home, &device).await);
            }
            build_devices_response(resources)
        }
        ControllerRequest::GetRooms => typed_outcome(
            load_rooms(&state.home).await,
            |rooms| json!({ "type": "rooms", "rooms": rooms }),
        ),
        ControllerRequest::Command {
            ref device_id,
            ref payload,
        } => {
            let result = match Uuid::parse_str(device_id) {
                Ok(id) => execute_set(&state.home, command_ledger_id, id, payload.clone(), 0).await,
                Err(_) => Err(nemu_home::commands::CommandError::DeviceNotFound),
            };
            match result {
                Ok(outcome) => build_command_result(true, Some(outcome.as_str()), None),
                Err(err) => build_command_result(false, None, Some((err.code(), err.to_string()))),
            }
        }
        ControllerRequest::ListMembers => typed_outcome(
            list_household_members(&state.home).await,
            |members| json!({ "type": "members", "members": members }),
        ),
        ControllerRequest::InviteMember { email } => typed_outcome(
            invite_member(&state.home, auth, &email).await,
            |member| json!({ "type": "member", "member": member }),
        ),
        ControllerRequest::RemoveMember { member_id } => {
            done_outcome(remove_member(&state.home, auth, &member_id).await)
        }
        ControllerRequest::SetMemberRole { member_id, role } => typed_outcome(
            nemu_home::members::set_member_role(&state.home, auth, &member_id, &role).await,
            |member| json!({ "type": "member", "member": member }),
        ),
        ControllerRequest::ListAccessClients => typed_outcome(
            list_household_access_clients(&state.home).await,
            |access_clients| json!({ "type": "accessClients", "accessClients": access_clients }),
        ),
        ControllerRequest::RevokeAccessClient { access_client_id } => {
            done_outcome(revoke_household_access_client(&state.home, auth, &access_client_id).await)
        }
        ControllerRequest::ListAccessClientApprovals => typed_outcome(
            list_access_client_approvals(&state.home, auth).await,
            |approvals| json!({ "type": "accessClientApprovals", "approvals": approvals }),
        ),
        ControllerRequest::DecideAccessClientApproval {
            approval_id,
            decision,
        } => typed_outcome(
            decide_access_client_approval(&state.home, auth, &approval_id, into_decision(decision))
                .await,
            |approval| json!({ "type": "accessClientApproval", "approval": approval }),
        ),
        ControllerRequest::ApproveChannelHandoff { handoff } => body_outcome(
            "channelHandoff",
            approve_channel_handoff(&state.home, auth, handoff).await,
        ),
        ControllerRequest::RevokeCurrent => done_outcome(revoke_current(&state.home, auth).await),
        ControllerRequest::LeaveHome => done_outcome(leave_home(&state.home, auth).await),
        ControllerRequest::GetCapabilitySnapshot => {
            let event = DeviceEvent::from_capability_snapshot(state.home.capabilities.snapshot());
            serde_json::to_value(&event).unwrap_or(JsonValue::Null)
        }
        ControllerRequest::WatchCapabilityChanges { renews } => {
            // Bound to the Access Client; pushes are sealed with the key
            // exported from this request.
            match crate::watches::register(
                state,
                auth.access_client_id,
                path,
                header,
                keys,
                renews.as_deref(),
            )
            .await
            {
                Ok(()) => json!({ "type": "capabilityWatchAck" }),
                Err(error) => {
                    tracing::warn!(%error, "capability watch registration failed");
                    error_message(
                        relay_error::WATCH_UNAVAILABLE,
                        "Live updates are unavailable right now.",
                    )
                }
            }
        }
        ControllerRequest::HistoryQuery { query } => {
            match nemu_home::capabilities::history_query::query_for_client(&state.home, auth, query)
                .await
            {
                Ok(outcome) => match serde_json::to_value(&outcome) {
                    Ok(mut body) => {
                        body["requestId"] = json!(request_id);
                        body
                    }
                    Err(_) => {
                        error_message(relay_error::HISTORY_UNAVAILABLE, "History query failed")
                    }
                },
                Err(error) => error_message(error.code(), error.message()),
            }
        }
        ControllerRequest::GetHomeTimezone => body_outcome(
            "homeTimezone",
            nemu_home::home_timezone::read_for_client(&state.home, auth).await,
        ),
        ControllerRequest::SetHomeTimezone { timezone } => body_outcome(
            "homeTimezone",
            nemu_home::home_timezone::set_for_client(&state.home, auth, &timezone).await,
        ),
        ControllerRequest::GetHomeLocation => body_outcome(
            "homeLocation",
            nemu_home::home_location::read_for_client(&state.home, auth).await,
        ),
        ControllerRequest::SetHomeLocation {
            latitude,
            longitude,
        } => body_outcome(
            "homeLocation",
            nemu_home::home_location::set_for_client(&state.home, auth, latitude, longitude).await,
        ),
        ControllerRequest::ClearHomeLocation => body_outcome(
            "homeLocation",
            nemu_home::home_location::clear_for_client(&state.home, auth).await,
        ),
        ControllerRequest::ListDeviceStateFields => body_outcome(
            "deviceStateFields",
            nemu_home::devices::list_state_fields_for_client(&state.home, auth).await,
        ),
        ControllerRequest::ListAutomations => body_outcome(
            "automations",
            automations::list_for_client(&state.home, auth).await,
        ),
        ControllerRequest::GetAutomation { automation_id } => body_outcome(
            "automation",
            automations::get_for_client(&state.home, auth, automation_id).await,
        ),
        ControllerRequest::CreateAutomation { automation } => body_outcome(
            "automation",
            automations::create_for_client(&state.home, auth, automation).await,
        ),
        ControllerRequest::UpdateAutomation {
            automation_id,
            automation,
        } => body_outcome(
            "automation",
            automations::update_for_client(&state.home, auth, automation_id, automation).await,
        ),
        ControllerRequest::DeleteAutomation { automation_id } => body_outcome(
            "automationDeleted",
            automations::delete_for_client(&state.home, auth, automation_id).await,
        ),
        ControllerRequest::SetAutomationEnabled {
            automation_id,
            enabled,
        } => body_outcome(
            "automation",
            automations::set_enabled_for_client(&state.home, auth, automation_id, enabled).await,
        ),
        ControllerRequest::RunAutomationNow { automation_id } => body_outcome(
            "automationRun",
            automations::run_now_for_client(&state.home, auth, automation_id).await,
        ),
        ControllerRequest::ListAutomationRuns {
            automation_id,
            cursor,
            limit,
        } => body_outcome(
            "automationRuns",
            automations::list_runs_for_client(&state.home, auth, automation_id, cursor, limit)
                .await,
        ),
        ControllerRequest::GetAutomationAttention => body_outcome(
            "automationAttention",
            automations::attention_for_client(&state.home, auth).await,
        ),
        ControllerRequest::GetBackupKey => body_outcome(
            "backupKey",
            nemu_home::backup_key::get_backup_key(&state.home, auth).await,
        ),
        ControllerRequest::ReplaceRecoveryKey => body_outcome(
            "recoveryKey",
            nemu_home::pairing::recovery_key::replace_recovery_key(&state.home, auth).await,
        ),
        ControllerRequest::ListBackups => body_outcome(
            "backups",
            home_backups::list_backups(&state.home, auth).await,
        ),
        ControllerRequest::DeleteLocalBackup { backup_id } => body_outcome(
            "localBackupDeleted",
            home_backups::delete_local_backup(&state.home, auth, &backup_id)
                .await
                .map(|backup_id| json!({ "backupId": backup_id })),
        ),
        ControllerRequest::SaveLocalBackup => body_outcome(
            "localBackupStarted",
            home_backups::save_local_backup(&state.home, auth).await,
        ),
        ControllerRequest::ReadLocalBackup {
            download_id,
            offset,
        } => body_outcome(
            "localBackupPiece",
            home_backups::read_local_backup(&state.home, auth, &download_id, offset).await,
        ),
        ControllerRequest::BeginRestore {
            confirm,
            previous_controller_retired,
            key,
        } => body_outcome(
            "restoreUpload",
            home_backups::begin_restore(
                &state.home,
                auth,
                home_backups::RestoreConfirmation {
                    confirm,
                    previous_controller_retired,
                },
                key,
            )
            .await,
        ),
        ControllerRequest::UploadRestorePiece {
            upload_id,
            offset,
            data,
            last,
        } => {
            let owner = nemu_home::members::require_owner(&state.home, auth).await;
            let progress = match owner {
                Ok(_) => {
                    home_backups::upload_restore_piece(
                        &state.home,
                        Some(auth.access_client_id),
                        &upload_id,
                        offset,
                        &data,
                        last,
                    )
                    .await
                }
                Err(error) => Err(error),
            };
            body_outcome("restoreProgress", progress)
        }
        ControllerRequest::GetRestoreOutcome => body_outcome(
            "restoreOutcome",
            home_backups::restore_outcome(&state.home, auth)
                .await
                .map(|restore| json!({ "restore": restore })),
        ),
        ControllerRequest::GetCloudBackupStatus => body_outcome(
            "cloudBackupStatus",
            cloud_backups::status(&state.home, auth).await,
        ),
        ControllerRequest::SetCloudBackup { on } => body_outcome(
            "cloudBackupStatus",
            cloud_backups::set_enabled(&state.home, auth, on).await,
        ),
        ControllerRequest::SetCloudBackupTime { time } => body_outcome(
            "cloudBackupStatus",
            cloud_backups::set_time(&state.home, auth, &time).await,
        ),
        ControllerRequest::BackUpNow => body_outcome(
            "cloudBackupStatus",
            cloud_backups::back_up_now(&state.home, auth).await,
        ),
        ControllerRequest::RestoreCloudBackup {
            confirm,
            previous_controller_retired,
            download_url,
            key,
        } => body_outcome(
            "cloudRestoreProgress",
            cloud_backups::restore_cloud_backup(
                &state.home,
                auth,
                home_backups::RestoreConfirmation {
                    confirm,
                    previous_controller_retired,
                },
                &download_url,
                key,
            )
            .await
            .map(|progress| json!({ "progress": progress })),
        ),
        ControllerRequest::GetCloudRestoreProgress => body_outcome(
            "cloudRestoreProgress",
            cloud_backups::restore_progress(&state.home, auth)
                .await
                .map(|progress| json!({ "progress": progress })),
        ),
        ControllerRequest::GetHomeMeterDesignation => {
            match nemu_home::capabilities::home_meter::read_designation_for_client(
                &state.home,
                auth,
            )
            .await
            {
                Ok(designation) => json!({
                    "type": "homeMeterDesignation",
                    "requestId": request_id,
                    "designation": designation,
                }),
                Err(error) => error_message(error.code(), &error.message()),
            }
        }
        ControllerRequest::DesignateHomeMeter { selection } => {
            match nemu_home::capabilities::home_meter::designate_for_client(
                &state.home,
                auth,
                selection,
            )
            .await
            {
                Ok(designation) => json!({
                    "type": "homeMeterDesignation",
                    "requestId": request_id,
                    "designation": designation,
                }),
                Err(error) => error_message(error.code(), &error.message()),
            }
        }
        ControllerRequest::ExportHistoryBackup => {
            match nemu_home::capabilities::history_backup::export_for_client(&state.home, auth)
                .await
            {
                Ok(archive) => json!({
                    "type": "historyBackup",
                    "requestId": request_id,
                    "archive": archive,
                }),
                Err(error) => error_message(error.code(), error.message()),
            }
        }
        ControllerRequest::ImportHistoryBackup { archive } => {
            match nemu_home::capabilities::history_backup::import_for_client(
                &state.home,
                auth,
                &archive,
            )
            .await
            {
                Ok(restored) => json!({
                    "type": "historyBackupRestored",
                    "requestId": request_id,
                    "automationsNotRestored": restored.not_restored,
                }),
                Err(error) => error_message(error.code(), error.message()),
            }
        }
        ControllerRequest::SwitchReleaseChannel { channel } => body_outcome(
            "switchReleaseChannel",
            nemu_home::updates::switch_release_channel(&state.home, auth, &channel).await,
        ),
        ControllerRequest::InstallRelease { platform_version } => body_outcome(
            "installRelease",
            nemu_home::updates::install_release(&state.home, auth, platform_version.as_deref())
                .await,
        ),
        ControllerRequest::RollbackRelease => body_outcome(
            "rollbackRelease",
            nemu_home::updates::rollback_release(&state.home, auth).await,
        ),
        ControllerRequest::RenameDevice { device_id, name } => {
            device_outcome(setup::rename_device(&state.home, auth, &device_id, &name).await)
        }
        ControllerRequest::AssignRoom {
            device_id,
            component_id,
            room_id,
        } => device_outcome(
            setup::assign_room(
                &state.home,
                auth,
                setup::RoomAssignment {
                    device_id,
                    component_id,
                    room_id,
                },
            )
            .await,
        ),
        ControllerRequest::GetDevice { device_id } => {
            device_outcome(setup::read_device(&state.home, auth, &device_id).await)
        }
        ControllerRequest::PatchDevice { device_id, patch } => {
            device_outcome(setup::patch_device(&state.home, auth, &device_id, patch).await)
        }
        ControllerRequest::PatchOutlet {
            device_id,
            outlet_id,
            name,
        } => done_outcome(
            setup::rename_outlet(&state.home, auth, &device_id, &outlet_id, &name).await,
        ),
        ControllerRequest::RemoveDevice { device_id } => {
            done_outcome(setup::remove_device(&state.home, auth, &device_id).await)
        }
        ControllerRequest::CreateRoom { name, sort_order } => {
            room_outcome(setup::create_room(&state.home, auth, &name, sort_order).await)
        }
        ControllerRequest::UpdateRoom {
            room_id,
            name,
            sort_order,
        } => room_outcome(
            setup::update_room(&state.home, auth, &room_id, name.as_deref(), sort_order).await,
        ),
        ControllerRequest::DeleteRoom {
            room_id,
            destination_room_id,
        } => done_outcome(
            setup::delete_room(&state.home, auth, &room_id, destination_room_id.as_deref()).await,
        ),
        ControllerRequest::CancelMatterCommission => typed_outcome(
            nemu_home::commissioning::cancel_matter_commission(&state.home, auth).await,
            |()| json!({ "type": "cancelMatterCommission", "ok": true }),
        ),
        ControllerRequest::CommissionMatter { request } => typed_outcome(
            nemu_home::commissioning::commission_matter(
                &state.home,
                auth,
                nemu_home::commissioning::Via::Lan,
                request,
            )
            .await,
            |()| json!({ "type": "commissionMatter", "ok": true }),
        ),
        ControllerRequest::GetMatterWifi => body_outcome(
            "matterWifi",
            nemu_home::commissioning::read_matter_wifi(&state.home, auth).await,
        ),
        ControllerRequest::SaveMatterWifi {
            wifi_ssid,
            wifi_password,
        } => body_outcome(
            "matterWifi",
            nemu_home::commissioning::save_matter_wifi(
                &state.home,
                auth,
                &wifi_ssid,
                &wifi_password,
            )
            .await,
        ),
        ControllerRequest::PermitJoin { seconds } => typed_outcome(
            nemu_home::commissioning::permit_zigbee_join(
                &state.home,
                auth,
                nemu_home::commissioning::Via::Relay,
                seconds,
            )
            .await,
            |seconds| json!({ "type": "permitJoin", "ok": true, "seconds": seconds }),
        ),
        ControllerRequest::GetSession => body_outcome(
            "session",
            nemu_home::session::read_session(&state.home, auth).await,
        ),
        ControllerRequest::GetSystemStatus => body_outcome(
            "systemStatus",
            nemu_home::system::read_system_status(&state.home, auth).await,
        ),
        ControllerRequest::GetHealthTrend { since } => body_outcome(
            "healthTrend",
            nemu_home::health_trend::read_health_trend(&state.home, auth, since).await,
        ),
        ControllerRequest::GetServiceLog { request } => body_outcome(
            "serviceLogSnapshot",
            nemu_home::service_log::read_service_log(&state.home, auth, request)
                .await
                .map(fit_in_reply),
        ),
        ControllerRequest::TailServiceLog { request } => match path {
            RequestPath::LocalLink(link) => typed_outcome(
                crate::tails::start(state, auth, link, (header, keys), request).await,
                |started| started,
            ),
            RequestPath::Relay(_) => LocalLinkOnly::TailServiceLog.refusal(),
        },
        ControllerRequest::EndServiceLogTail { request_id } => {
            state
                .service_log_tails
                .end(auth.access_client_id, &request_id)
                .await
        }
        ControllerRequest::OpenUpdaterLink { offer } => match path {
            RequestPath::LocalLink(_) => body_outcome(
                "updaterLink",
                nemu_home::updates::open_updater_link(&state.home, auth, &offer).await,
            ),
            RequestPath::Relay(_) => LocalLinkOnly::OpenUpdaterLink.refusal(),
        },
        ControllerRequest::ReleaseStatus => body_outcome(
            "releaseStatus",
            nemu_home::updates::read_release_status(&state.home, auth).await,
        ),
        ControllerRequest::LocalReleaseStatus => body_outcome(
            "localReleaseStatus",
            nemu_home::updates::read_local_release_status(&state.home, auth).await,
        ),
    }
}

/// Convex refuses a Relay reply whose ciphertext is longer than 256 Ki
/// characters. Base64url adds a third to the sealed bytes, and the nonce and
/// tag add 28; this plaintext size leaves room for both.
const MAX_REPLY_PLAINTEXT_BYTES: usize = 190 * 1024;
/// The reply's fields around its lines.
const SNAPSHOT_REPLY_OVERHEAD: usize = 64;

/// The newest lines that fit one Relay reply. A Log reader snapshot can be
/// larger, so the older lines are left out and the snapshot is `truncated`.
fn fit_in_reply(snapshot: ServiceLogSnapshot) -> ServiceLogSnapshot {
    let mut bytes = SNAPSHOT_REPLY_OVERHEAD;
    let kept = snapshot
        .lines
        .iter()
        .rev()
        .take_while(|line| {
            let encoded = serde_json::to_string(line).map_or(usize::MAX, |json| json.len());
            bytes = bytes.saturating_add(encoded).saturating_add(1);
            bytes <= MAX_REPLY_PLAINTEXT_BYTES
        })
        .count();
    let ServiceLogSnapshot {
        mut lines,
        truncated,
    } = snapshot;
    let left_out = lines.len() - kept;
    lines.drain(..left_out);
    ServiceLogSnapshot {
        lines,
        truncated: truncated || left_out > 0,
    }
}

fn build_devices_response<T: serde::Serialize>(devices: T) -> JsonValue {
    json!({ "type": "devices", "devices": devices })
}

fn build_command_result(
    ok: bool,
    outcome: Option<&str>,
    error: Option<(&str, String)>,
) -> JsonValue {
    let mut message = json!({ "type": "commandResult", "ok": ok });
    if let Some(outcome) = outcome {
        message["outcome"] = json!(outcome);
    }
    if let Some((code, msg)) = error {
        message["error"] = json!({ "code": code, "message": msg });
    }
    message
}

/// The message `body` builds, or the error as a LAN caller would get it.
fn typed_outcome<T, E: Into<Error>>(
    result: Result<T, E>,
    body: impl FnOnce(T) -> JsonValue,
) -> JsonValue {
    match result {
        Ok(value) => body(value),
        Err(error) => api_error_message(&error.into()),
    }
}

/// The LAN response body, plus the Relay message `type`.
fn body_outcome<T: serde::Serialize, E: Into<Error>>(
    message_type: &str,
    result: Result<T, E>,
) -> JsonValue {
    let result = result.map_err(Into::into).and_then(|value| {
        serde_json::to_value(value).map_err(|error| Error::internal(error.to_string()))
    });
    typed_outcome(result, |mut body| {
        body["type"] = json!(message_type);
        body
    })
}

fn device_outcome(
    result: Result<nemu_home::events::DeviceResource, setup::SetupError>,
) -> JsonValue {
    typed_outcome(
        result,
        |device| json!({ "type": "device", "device": device }),
    )
}

fn room_outcome(result: Result<nemu_home::events::RoomResource, setup::SetupError>) -> JsonValue {
    typed_outcome(result, |room| json!({ "type": "room", "room": room }))
}

fn done_outcome<E: Into<Error>>(result: Result<(), E>) -> JsonValue {
    match result {
        Ok(()) => build_command_result(true, None, None),
        Err(error) => api_error_message(&error.into()),
    }
}

/// An error over Relay carries the same code, message, and details as on LAN.
/// The Relay has no status: only the code tells the client what happened.
pub(crate) fn api_error_message(error: &Error) -> JsonValue {
    let mut body = json!({ "code": error.code, "message": error.message });
    if let Some(details) = &error.details {
        body["details"] = (**details).clone();
    }
    json!({ "type": "commandResult", "ok": false, "error": body })
}

pub(crate) fn error_message(code: &str, message: &str) -> JsonValue {
    build_command_result(false, None, Some((code, message.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_local_link_only_action_is_refused_over_the_relay_by_its_own_name() {
        for name in [
            "commissionMatter",
            "getMatterWifi",
            "saveMatterWifi",
            "tailServiceLog",
            "openUpdaterLink",
            "replaceRecoveryKey",
            "saveLocalBackup",
            "readLocalBackup",
            "beginRestore",
            "uploadRestorePiece",
        ] {
            let only = LocalLinkOnly::of(name).expect(name);
            assert_eq!(only.action(), name);
            let plaintext = serde_json::to_vec(&json!({ "type": name })).unwrap();
            assert!(matches!(
                parse_action(&plaintext, RequestPath::RELAY),
                Err(ActionRejection::NeedsLocalLink(refused)) if refused == only
            ));
        }
        assert_eq!(LocalLinkOnly::of("getRooms"), None);
        // Relay envelopes are sealed end to end: an Owner away from home
        // gets the Backup key over the Relay too (ADR-0050).
        assert_eq!(LocalLinkOnly::of("getBackupKey"), None);
    }
}
