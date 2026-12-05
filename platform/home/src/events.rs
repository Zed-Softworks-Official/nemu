use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::devices::limits::DeviceLimits;

/// Wire events matching `@nemu/protocol` `deviceEventSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeviceEvent {
    #[serde(rename = "deviceState")]
    DeviceState {
        #[serde(rename = "deviceId")]
        device_id: String,
        state: JsonValue,
    },
    #[serde(rename = "deviceJoined")]
    DeviceJoined {
        device: DeviceResource,
    },
    #[serde(rename = "deviceLeft")]
    DeviceLeft {
        #[serde(rename = "deviceId")]
        device_id: String,
    },
    Interview {
        #[serde(rename = "externalId")]
        external_id: String,
        status: InterviewStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    #[serde(rename = "commissionProgress")]
    CommissionProgress {
        stage: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Resync,
    Health {
        mqtt: bool,
        zigbee: bool,
        matter: bool,
        db: bool,
    },
    #[serde(rename = "commandResult")]
    CommandResult {
        #[serde(rename = "requestId")]
        request_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outcome: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ErrorBody>,
    },
    #[serde(rename = "capabilitySnapshot")]
    CapabilitySnapshot {
        epoch: crate::capabilities::StateEpoch,
        revision: u64,
        capabilities: Vec<crate::capabilities::CapabilityState>,
    },
    #[serde(rename = "capabilityChange")]
    CapabilityChange {
        epoch: crate::capabilities::StateEpoch,
        revision: u64,
        state: crate::capabilities::CapabilityState,
    },
    /// Commissioning progress in Protocol-neutral steps. Sent over the LAN
    /// WebSocket and as a sealed Relay push on the capability watch; it
    /// carries only enums (`commissioning_progress.rs`).
    #[serde(rename = "commissioningStep")]
    CommissioningStep(crate::commissioning_progress::CommissioningProgress),
    /// An Automation was created, changed or deleted (NEM-416). Carries the
    /// id only; clients read the Automation again.
    #[serde(rename = "automationChanged")]
    AutomationChanged {
        #[serde(rename = "automationId")]
        automation_id: uuid::Uuid,
        change: AutomationChange,
    },
    /// An Automation run became final, including a skipped run (NEM-417).
    /// Carries ids only; clients read the runs again.
    #[serde(rename = "automationRunFinished")]
    AutomationRunFinished {
        #[serde(rename = "automationId")]
        automation_id: uuid::Uuid,
        #[serde(rename = "runId")]
        run_id: uuid::Uuid,
    },
    /// The Home timezone or its waiting change moved. Carries nothing:
    /// clients read it again.
    HomeTimezoneChanged,
    /// The Home location was set or cleared. Carries nothing: clients read
    /// it again.
    HomeLocationChanged,
    /// Schedules paused or resumed because Trustworthy time changed
    /// (NEM-418), so the Automation attention summary did. Carries nothing:
    /// clients read the summary again, which filters by role.
    AutomationAttentionChanged,
    /// The Relay's watch loop fell behind the Home events and dropped some
    /// (NEM-440). Never emitted on the Home events channel: the watches send
    /// it in place of what they missed. Carries nothing: clients read the
    /// Automations, their runs, the attention summary and the Home timezone
    /// and location again.
    HomeEventsMissed,
}

/// What happened to an Automation, as `automationChanged` says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationChange {
    Created,
    Updated,
    Deleted,
}

impl DeviceEvent {
    pub fn from_capability_snapshot(snapshot: crate::capabilities::CapabilitySnapshot) -> Self {
        Self::CapabilitySnapshot {
            epoch: snapshot.epoch,
            revision: snapshot.revision,
            capabilities: snapshot.capabilities,
        }
    }

    pub fn from_capability_change(change: crate::capabilities::CapabilityChange) -> Self {
        Self::CapabilityChange {
            epoch: change.epoch,
            revision: change.revision,
            state: change.state,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InterviewStatus {
    Started,
    Successful,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<JsonValue>,
}

/// Device resource matching `@nemu/protocol` `deviceSchema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceResource {
    pub(crate) id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub(crate) device_type: crate::devices::DeviceType,
    pub(crate) protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) room_id: Option<String>,
    pub(crate) online: bool,
    #[serde(rename = "externalId")]
    pub(crate) external_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) state: Option<JsonValue>,
    /// Components assigned to a Room other than the Device's, by Component ID.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) component_rooms: BTreeMap<String, String>,
    /// The Device's own value limits. Absent when it reports none.
    #[serde(default, skip_serializing_if = "DeviceLimits::is_empty")]
    pub(crate) limits: DeviceLimits,
}

impl DeviceResource {
    pub(crate) fn from_device(
        device: &crate::db::models::Device,
        online: bool,
        state: Option<JsonValue>,
    ) -> Self {
        Self {
            id: device.id.to_string(),
            name: device.friendly_name.clone(),
            device_type: crate::devices::DeviceType::parse(&device.device_type),
            protocol: device.protocol.clone(),
            model: device.model.clone(),
            room_id: device.room_id.map(|id| id.to_string()),
            online,
            external_id: device.external_id.clone(),
            state,
            component_rooms: BTreeMap::new(),
            limits: DeviceLimits::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomResource {
    pub(crate) id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) sort_order: Option<i32>,
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::DeviceEvent;
    use crate::capabilities::{
        Availability, CapabilityChange, CapabilityId, CapabilityKind, CapabilityState,
        NumericValue, StateEpoch,
    };

    #[test]
    fn capability_change_uses_the_shared_transport_shape() {
        let event = DeviceEvent::from_capability_change(CapabilityChange {
            epoch: StateEpoch::from_uuid(Uuid::nil()),
            revision: 5,
            state: CapabilityState {
                capability_id: CapabilityId::from_uuid(Uuid::nil()),
                device: crate::capabilities::DeviceIdentity::new("matter", "plug-1")
                    .expect("device identity"),
                physical_scope: crate::capabilities::PhysicalScope::Device,
                kind: CapabilityKind::Power,
                value: Some(NumericValue::for_test(1500, 3, "limits")),
                availability: Availability::Available,
                observed_at: None,
                received_at: None,
                revision: 5,
            },
        });
        let json = serde_json::to_value(&event).expect("capability change serializes");
        assert_eq!(json["type"], "capabilityChange");
        assert_eq!(json["revision"], 5);
        assert_eq!(
            json["state"]["capabilityId"],
            "00000000-0000-0000-0000-000000000000"
        );
        assert_eq!(json["state"]["kind"], "power");
        assert_eq!(json["state"]["device"]["protocol"], "matter");
        assert_eq!(json["state"]["device"]["externalId"], "plug-1");
        assert_eq!(json["state"]["physicalScope"]["kind"], "device");
        assert_eq!(json["state"]["availability"]["status"], "available");
        assert_eq!(json["state"]["value"]["constraintRevisionId"], "limits");
        assert!(json["state"].get("observedAt").is_none());
    }

    fn stored_device(device_type: &str) -> crate::db::models::Device {
        crate::db::models::Device {
            id: Uuid::nil(),
            external_id: "0x1".into(),
            protocol: "zigbee".into(),
            friendly_name: "Hall sensor".into(),
            device_type: device_type.into(),
            model: None,
            room_id: None,
            enabled: true,
            last_seen: None,
            created_at: None,
            updated_at: None,
        }
    }

    fn wire_type(device_type: &str) -> serde_json::Value {
        let resource = super::DeviceResource::from_device(&stored_device(device_type), true, None);
        serde_json::to_value(resource).expect("device serializes")["type"].clone()
    }

    #[test]
    fn a_stored_device_type_core_does_not_recognise_reads_as_other() {
        assert_eq!(wire_type("Router"), "other");
        assert_eq!(wire_type("enddevice"), "other");
        assert_eq!(wire_type("thermometer"), "other");
    }

    #[test]
    fn a_stored_device_type_from_the_list_reads_as_itself() {
        assert_eq!(wire_type("occupancy"), "occupancy");
        assert_eq!(wire_type("strip"), "strip");
    }
}

impl From<&crate::db::models::Room> for RoomResource {
    fn from(room: &crate::db::models::Room) -> Self {
        Self {
            id: room.id.to_string(),
            name: room.name.clone(),
            sort_order: Some(room.sort_order),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientWsMessage {
    #[serde(rename = "command")]
    Command {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        payload: JsonValue,
    },
    #[serde(rename = "requestCapabilitySnapshot")]
    RequestCapabilitySnapshot,
    #[serde(rename = "historyQuery")]
    HistoryQuery {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(flatten)]
        query: crate::capabilities::history_query::HistoryQueryRequest,
    },
    #[serde(rename = "designateHomeMeter")]
    DesignateHomeMeter {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(flatten)]
        selection: crate::capabilities::home_meter::DesignationSelection,
    },
    #[serde(rename = "getHomeMeterDesignation")]
    GetHomeMeterDesignation {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    #[serde(rename = "exportHistoryBackup")]
    ExportHistoryBackup {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    #[serde(rename = "importHistoryBackup")]
    ImportHistoryBackup {
        #[serde(rename = "requestId")]
        request_id: String,
        archive: String,
    },
    /// Starts a Service log tail (ADR-0042). LAN only.
    #[serde(rename = "tailServiceLog")]
    TailServiceLog {
        #[serde(rename = "requestId")]
        request_id: String,
        service: crate::system::Service,
        #[serde(default)]
        since: Option<chrono::DateTime<chrono::Utc>>,
    },
    #[serde(rename = "endServiceLogTail")]
    EndServiceLogTail {
        #[serde(rename = "requestId")]
        request_id: String,
    },
}
