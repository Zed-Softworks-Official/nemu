//! Device and Room setup operations.
//!
//! Each operation is one function that the LAN HTTP handler and the Relay
//! handler both call, so authorization cannot differ between the two paths
//! (ADR-0023). Owners and Members may perform every operation here (ADR-0006).

use crate::error::ErrorKind;
use diesel::pg::PgConnection;
use diesel::prelude::*;
use uuid::Uuid;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::capabilities::{DeviceIdentity, PhysicalScope};
use crate::db::models::{NewRoom, Room, UpdateDevice, UpdateRoom};
use crate::db::schema::rooms;
use crate::devices::Protocol;
use crate::devices::setup_store::{self, RoomDeletion, RoomMove};
use crate::error::Error;
use crate::events::{DeviceResource, RoomResource};
use crate::pairing::members::{MembershipRefusal, active_membership};
use crate::state::Home;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SetupError {
    /// The Device does not expose a Component with this ID.
    ComponentNotFound,
    Unauthenticated,
    Forbidden,
    InvalidName,
    InvalidId,
    InvalidRoom,
    InvalidComponent,
    EmptyPatch,
    DeviceNotFound,
    RoomNotFound,
    /// A Room cannot be deleted into itself.
    InvalidDestination,
    /// The Room chosen to receive a deleted Room's contents does not exist.
    DestinationNotFound,
    AdapterUnavailable(String),
    RemoveFailed(String),
    /// A Home backup is running (ADR-0049).
    BackupRunning,
    Internal(String),
}

impl SetupError {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Unauthenticated => "unauthorized",
            Self::Forbidden => "inactive_membership",
            Self::InvalidName => "invalid_name",
            Self::InvalidId => "invalid_id",
            Self::InvalidRoom => "invalid_room",
            Self::InvalidComponent => "invalid_component",
            Self::EmptyPatch => "empty_patch",
            Self::DeviceNotFound => "device_not_found",
            Self::RoomNotFound => "room_not_found",
            Self::InvalidDestination => "invalid_destination",
            Self::DestinationNotFound => "destination_not_found",
            Self::ComponentNotFound => "component_not_found",
            Self::AdapterUnavailable(_) => "mqtt_error",
            Self::RemoveFailed(_) => "device_remove_failed",
            Self::BackupRunning => crate::backup_activity::BACKUP_RUNNING,
            Self::Internal(_) => "internal_error",
        }
    }

    pub(crate) fn message(&self) -> String {
        match self {
            Self::Unauthenticated => "Pair this Access Client with a Membership first".into(),
            Self::Forbidden => "This Membership is not active".into(),
            Self::InvalidName => format!("Names must be 1 to {MAX_NAME_CHARS} characters"),
            Self::InvalidId => "Device and Room IDs must be UUIDs".into(),
            Self::InvalidRoom => "roomId must be a Room UUID or null".into(),
            Self::InvalidComponent => {
                format!("componentId must be 1 to {MAX_NAME_CHARS} characters")
            }
            Self::EmptyPatch => "Provide name and/or sortOrder".into(),
            Self::DeviceNotFound => "Device not found".into(),
            Self::RoomNotFound => "Room not found".into(),
            Self::ComponentNotFound => "This Device has no Component with that ID".into(),
            Self::InvalidDestination => {
                "Choose another Room, or No Room, for this Room's Devices".into()
            }
            Self::DestinationNotFound => "The destination Room no longer exists".into(),
            Self::BackupRunning => crate::backup_activity::BACKUP_RUNNING_MESSAGE.into(),
            Self::AdapterUnavailable(message)
            | Self::RemoveFailed(message)
            | Self::Internal(message) => message.clone(),
        }
    }

    fn status(&self) -> ErrorKind {
        match self {
            Self::Unauthenticated => ErrorKind::Unauthorized,
            Self::Forbidden => ErrorKind::Forbidden,
            Self::InvalidName
            | Self::InvalidId
            | Self::InvalidRoom
            | Self::InvalidComponent
            | Self::EmptyPatch
            | Self::InvalidDestination => ErrorKind::BadRequest,
            Self::DeviceNotFound
            | Self::RoomNotFound
            | Self::ComponentNotFound
            | Self::DestinationNotFound => ErrorKind::NotFound,
            Self::AdapterUnavailable(_) | Self::RemoveFailed(_) => ErrorKind::ServiceUnavailable,
            Self::BackupRunning => ErrorKind::Conflict,
            Self::Internal(_) => ErrorKind::Internal,
        }
    }

    /// Structured context for clients. No setup error carries any today;
    /// LAN and Relay both forward it when one does.
    pub(crate) fn details(&self) -> Option<serde_json::Value> {
        None
    }
}

impl From<SetupError> for Error {
    fn from(error: SetupError) -> Self {
        Error::new(error.status(), error.code(), error.message()).with_details(error.details())
    }
}

/// Device, Room, and Component names share the 255-character column limit.
const MAX_NAME_CHARS: usize = 255;

pub(crate) fn parse_name(raw: &str) -> Result<String, SetupError> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(SetupError::InvalidName);
    }
    Ok(name.to_string())
}

pub(crate) fn parse_id(raw: &str) -> Result<Uuid, SetupError> {
    Uuid::parse_str(raw.trim()).map_err(|_| SetupError::InvalidId)
}

/// `None` or an empty string means "no Room".
pub(crate) fn parse_room_target(raw: Option<&str>) -> Result<Option<Uuid>, SetupError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(id) => Uuid::parse_str(id)
            .map(Some)
            .map_err(|_| SetupError::InvalidRoom),
    }
}

pub(crate) fn parse_component_id(raw: &str) -> Result<String, SetupError> {
    let id = raw.trim();
    if id.is_empty() || id.chars().count() > MAX_NAME_CHARS {
        return Err(SetupError::InvalidComponent);
    }
    Ok(id.to_string())
}

/// The Room to delete and where its contents go. The destination is required:
/// a Room ID, or `None` for No Room. It cannot be the Room itself.
pub(crate) fn parse_room_deletion(
    room_id: &str,
    destination: Option<&str>,
) -> Result<(Uuid, Option<Uuid>), SetupError> {
    let room_id = parse_id(room_id)?;
    let destination = parse_room_target(destination)?;
    if destination == Some(room_id) {
        return Err(SetupError::InvalidDestination);
    }
    Ok((room_id, destination))
}

/// The one Audit log entry for a Room deletion.
pub(crate) fn room_deletion_audit(actor_user_id: Option<String>, moved: &RoomMove) -> AuditWrite {
    let destination = moved
        .destination
        .map_or_else(|| "No Room".to_string(), |id| format!("room {id}"));
    AuditWrite {
        kind: AuditKind::RoomDeletion,
        actor_user_id,
        summary: format!(
            "deleted room {}, moving {} devices and {} components to {destination}",
            moved.room_id, moved.devices_moved, moved.components_moved
        ),
        detail: serde_json::json!({
            "roomId": moved.room_id,
            "roomName": moved.room_name,
            "destinationRoomId": moved.destination,
            "devicesMoved": moved.devices_moved,
            "componentsMoved": moved.components_moved,
        }),
    }
}

/// One Device or Component Room assignment. `component_id` targets a
/// Component; `room_id: None` clears the assignment.
#[derive(Debug, Clone)]
pub struct RoomAssignment {
    pub device_id: String,
    pub component_id: Option<String>,
    pub room_id: Option<String>,
}

/// One Device, as the Device list shows it.
pub async fn read_device(
    state: &Home,
    auth: &AuthenticatedClient,
    device_id: &str,
) -> Result<DeviceResource, SetupError> {
    authorize_caller(state, auth).await?;
    let device = state
        .registry
        .get(parse_id(device_id)?)
        .await
        .ok_or(SetupError::DeviceNotFound)?;
    Ok(state.registry.to_resource(state, &device).await)
}

/// A change to a Device's name, its Room, or both.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePatch {
    pub name: Option<String>,
    /// Absent leaves the Room alone; `Some(None)` clears it.
    #[serde(default, deserialize_with = "present")]
    pub room_id: Option<Option<String>>,
}

fn present<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    <Option<String> as serde::Deserialize>::deserialize(deserializer).map(Some)
}

/// Renames a Device and assigns its Room. A bad Room is refused before the
/// rename, so it changes nothing.
pub async fn patch_device(
    state: &Home,
    auth: &AuthenticatedClient,
    device_id: &str,
    patch: DevicePatch,
) -> Result<DeviceResource, SetupError> {
    if patch.name.is_some()
        && let Some(room_id) = &patch.room_id
    {
        check_room_target(state, auth, room_id.as_deref()).await?;
    }
    let mut resource = None;
    if let Some(name) = patch.name {
        resource = Some(rename_device(state, auth, device_id, &name).await?);
    }
    if let Some(room_id) = patch.room_id {
        let assignment = RoomAssignment {
            device_id: device_id.to_string(),
            component_id: None,
            room_id,
        };
        resource = Some(assign_room(state, auth, assignment).await?);
    }
    match resource {
        Some(resource) => Ok(resource),
        None => read_device(state, auth, device_id).await,
    }
}

/// Rename a Device. The adapter learns the new name before Core stores it.
pub async fn rename_device(
    state: &Home,
    auth: &AuthenticatedClient,
    device_id: &str,
    name: &str,
) -> Result<DeviceResource, SetupError> {
    authorize_caller(state, auth).await?;
    refuse_during_backup(state)?;
    let device_id = parse_id(device_id)?;
    let name = parse_name(name)?;
    let existing = state
        .registry
        .get(device_id)
        .await
        .ok_or(SetupError::DeviceNotFound)?;
    if name == existing.friendly_name {
        return Ok(state.registry.to_resource(state, &existing).await);
    }
    state
        .commands
        .rename_device(
            crate::devices::device_protocol(&existing),
            &existing.external_id,
            &name,
        )
        .await
        .map_err(SetupError::AdapterUnavailable)?;
    let device = state
        .registry
        .update_device(
            &state.db,
            device_id,
            UpdateDevice {
                friendly_name: Some(name),
                ..UpdateDevice::default()
            },
        )
        .await
        .map_err(SetupError::Internal)?;
    Ok(state.registry.to_resource(state, &device).await)
}

/// Assign a Device, or one of its Components, to a Room.
pub async fn assign_room(
    state: &Home,
    auth: &AuthenticatedClient,
    assignment: RoomAssignment,
) -> Result<DeviceResource, SetupError> {
    authorize_caller(state, auth).await?;
    let device_id = parse_id(&assignment.device_id)?;
    let component_id = assignment
        .component_id
        .as_deref()
        .map(parse_component_id)
        .transpose()?;
    let room_id = parse_room_target(assignment.room_id.as_deref())?;
    let device = state
        .registry
        .get(device_id)
        .await
        .ok_or(SetupError::DeviceNotFound)?;
    ensure_room_exists(state, room_id).await?;
    match component_id {
        Some(component_id) => {
            ensure_component_exposed(state, &device, &component_id, room_id).await?;
            state
                .registry
                .set_component_room(&state.db, device_id, component_id, room_id)
                .await
                .map_err(SetupError::Internal)?;
        }
        None => {
            state
                .registry
                .update_device(
                    &state.db,
                    device_id,
                    UpdateDevice {
                        room_id: Some(room_id),
                        ..UpdateDevice::default()
                    },
                )
                .await
                .map_err(SetupError::Internal)?;
        }
    }
    let device = state
        .registry
        .get(device_id)
        .await
        .ok_or(SetupError::DeviceNotFound)?;
    Ok(state.registry.to_resource(state, &device).await)
}

/// Check a Room target without changing anything: the caller may set up
/// Devices, and the Room is `None` or exists. A rename that is paired with a
/// Room assignment calls this first, so a bad `roomId` changes nothing.
pub async fn check_room_target(
    state: &Home,
    auth: &AuthenticatedClient,
    room_id: Option<&str>,
) -> Result<(), SetupError> {
    authorize_caller(state, auth).await?;
    ensure_room_exists(state, parse_room_target(room_id)?).await
}

/// A Component Room assignment must name a Component the Device exposes.
/// Clearing an assignment the Device no longer exposes stays allowed, so a
/// stale assignment can be cleaned up.
async fn ensure_component_exposed(
    state: &Home,
    device: &crate::db::models::Device,
    component_id: &str,
    room_id: Option<Uuid>,
) -> Result<(), SetupError> {
    let identity = DeviceIdentity {
        protocol: device.protocol.clone(),
        external_id: device.external_id.clone(),
    };
    let snapshot = state.capabilities.snapshot();
    let exposed = device_exposes_component(
        snapshot
            .capabilities
            .iter()
            .map(|capability| (&capability.device, &capability.physical_scope)),
        &identity,
        component_id,
    );
    let clearing_existing = room_id.is_none()
        && state
            .registry
            .to_resource(state, device)
            .await
            .component_rooms
            .contains_key(component_id);
    if exposed || clearing_existing {
        Ok(())
    } else {
        Err(SetupError::ComponentNotFound)
    }
}

/// Whether any Capability of `device` belongs to the Component `component_id`.
pub(crate) fn device_exposes_component<'a>(
    scopes: impl IntoIterator<Item = (&'a DeviceIdentity, &'a PhysicalScope)>,
    device: &DeviceIdentity,
    component_id: &str,
) -> bool {
    scopes.into_iter().any(|(owner, scope)| {
        owner == device
            && matches!(scope, PhysicalScope::Component { component_id: id } if id == component_id)
    })
}

async fn ensure_room_exists(state: &Home, room_id: Option<Uuid>) -> Result<(), SetupError> {
    if let Some(room_id) = room_id
        && !with_conn(state, move |conn| setup_store::room_exists(conn, room_id)).await?
    {
        return Err(SetupError::RoomNotFound);
    }
    Ok(())
}

/// Remove a Device from its adapter and keep a Device tombstone (ADR-0017).
pub async fn remove_device(
    state: &Home,
    auth: &AuthenticatedClient,
    device_id: &str,
) -> Result<(), SetupError> {
    authorize_caller(state, auth).await?;
    refuse_during_backup(state)?;
    let device_id = parse_id(device_id)?;
    let existing = state
        .registry
        .get(device_id)
        .await
        .ok_or(SetupError::DeviceNotFound)?;
    let protocol = crate::devices::device_protocol(&existing);
    audit::record(
        &state.db,
        AuditWrite {
            kind: AuditKind::DeviceRemoval,
            actor_user_id: auth.user_id.clone(),
            summary: format!("removed device {device_id}"),
            detail: serde_json::json!({
                "deviceId": device_id,
                "protocol": protocol.as_str(),
            }),
        },
    )
    .await
    .map_err(SetupError::Internal)?;
    if let Err(error) = state
        .commands
        .remove_device(protocol, &existing.external_id)
        .await
        && !remove_already_gone(&error)
    {
        return Err(SetupError::RemoveFailed(error));
    }
    state
        .registry
        .mark_left(state, protocol, &existing.external_id)
        .await
        .map_err(SetupError::Internal)?;
    Ok(())
}

pub async fn create_room(
    state: &Home,
    auth: &AuthenticatedClient,
    name: &str,
    sort_order: Option<i32>,
) -> Result<RoomResource, SetupError> {
    authorize_caller(state, auth).await?;
    let name = parse_name(name)?;
    let sort_order = sort_order.unwrap_or(0);
    let room = with_conn(state, move |conn| {
        diesel::insert_into(rooms::table)
            .values(NewRoom {
                name: &name,
                sort_order,
            })
            .returning(Room::as_returning())
            .get_result::<Room>(conn)
    })
    .await?;
    Ok(RoomResource::from(&room))
}

/// Rename a Room or change its display order.
pub async fn update_room(
    state: &Home,
    auth: &AuthenticatedClient,
    room_id: &str,
    name: Option<&str>,
    sort_order: Option<i32>,
) -> Result<RoomResource, SetupError> {
    authorize_caller(state, auth).await?;
    let room_id = parse_id(room_id)?;
    let update = UpdateRoom {
        name: name.map(parse_name).transpose()?,
        sort_order,
    };
    if update.name.is_none() && update.sort_order.is_none() {
        return Err(SetupError::EmptyPatch);
    }
    let room = with_conn(state, move |conn| {
        diesel::update(rooms::table.filter(rooms::id.eq(room_id)))
            .set(update)
            .returning(Room::as_returning())
            .get_result::<Room>(conn)
            .optional()
    })
    .await?
    .ok_or(SetupError::RoomNotFound)?;
    Ok(RoomResource::from(&room))
}

/// Delete a Room, moving its Devices and explicitly assigned Components to
/// `destination` (`None` is No Room) in one transaction with one Audit log
/// entry. An invalid destination changes nothing.
pub async fn delete_room(
    state: &Home,
    auth: &AuthenticatedClient,
    room_id: &str,
    destination: Option<&str>,
) -> Result<(), SetupError> {
    authorize_caller(state, auth).await?;
    let (room_id, destination) = parse_room_deletion(room_id, destination)?;
    let actor = auth.user_id.clone();
    let deletion = with_conn(state, move |conn| {
        setup_store::delete_room_moving_contents(conn, room_id, destination, |moved| {
            room_deletion_audit(actor, moved)
        })
    })
    .await?;
    match deletion {
        RoomDeletion::Deleted(_) => {
            // Devices and Component assignments changed in the database.
            state
                .registry
                .load_from_db(&state.db)
                .await
                .map_err(SetupError::Internal)?;
            Ok(())
        }
        RoomDeletion::NotFound => Err(SetupError::RoomNotFound),
        RoomDeletion::DestinationIsRoom => Err(SetupError::InvalidDestination),
        RoomDeletion::DestinationNotFound => Err(SetupError::DestinationNotFound),
    }
}

/// Active Owners and Members may set up Devices and Rooms, and delete Rooms
/// (ADR-0006).
/// Device management waits for a running Home backup (ADR-0049).
fn refuse_during_backup(state: &Home) -> Result<(), SetupError> {
    if state.backup_activity.blocks_device_management() {
        Err(SetupError::BackupRunning)
    } else {
        Ok(())
    }
}

async fn authorize_caller(state: &Home, auth: &AuthenticatedClient) -> Result<(), SetupError> {
    match active_membership(&state.db, auth).await {
        Ok(_) => Ok(()),
        Err(MembershipRefusal::Unauthenticated) => Err(SetupError::Unauthenticated),
        Err(MembershipRefusal::Inactive) => Err(SetupError::Forbidden),
        Err(MembershipRefusal::Internal(error)) => Err(SetupError::Internal(error)),
    }
}

async fn with_conn<T, F>(state: &Home, work: F) -> Result<T, SetupError>
where
    T: Send + 'static,
    F: FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
{
    let conn = state
        .db
        .get()
        .await
        .map_err(|error| SetupError::Internal(error.to_string()))?;
    conn.interact(work)
        .await
        .map_err(|error| SetupError::Internal(error.to_string()))?
        .map_err(|error| SetupError::Internal(error.to_string()))
}

/// The adapter already finished removing this Device.
pub(crate) fn remove_already_gone(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("not found")
        || lower.contains("already removed")
        || lower.contains("already gone")
        || lower.contains("no such device")
        || lower.contains("does not exist")
}

/// Renames one outlet of a Matter power strip on the Matter adapter.
pub async fn rename_outlet(
    state: &Home,
    auth: &AuthenticatedClient,
    device_id: &str,
    outlet_id: &str,
    name: &str,
) -> crate::error::Result<()> {
    authorize_caller(state, auth).await?;
    refuse_during_backup(state)?;
    let device_id = parse_id(device_id)?;
    let device = state
        .registry
        .get(device_id)
        .await
        .ok_or_else(|| Error::not_found("device_not_found", "device not found"))?;
    if crate::devices::device_protocol(&device) != Protocol::Matter {
        return Err(Error::bad_request(
            "outlet_rename_unsupported",
            "only Matter power-strip outlets can be renamed",
        ));
    }
    let outlet_id = outlet_id.trim();
    if outlet_id.is_empty() {
        return Err(Error::bad_request(
            "invalid_outlet",
            "outlet id must not be empty",
        ));
    }
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::bad_request("invalid_name", "name must not be empty"));
    }
    state
        .commands
        .rename_device(
            Protocol::Matter,
            &format!("{}#{}", device.external_id, outlet_id),
            name,
        )
        .await
        .map_err(|e| Error::service_unavailable("mqtt_error", e))?;
    Ok(())
}

/// The Home's Rooms in display order, for LAN and Relay alike.
pub async fn load_rooms(state: &crate::Home) -> crate::error::Result<Vec<RoomResource>> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| Error::internal(e.to_string()))?;
    let rows = conn
        .interact(|conn| {
            rooms::table
                .order(rooms::sort_order.asc())
                .select(Room::as_select())
                .load::<Room>(conn)
        })
        .await
        .map_err(|e| Error::internal(e.to_string()))?
        .map_err(|e| Error::internal(e.to_string()))?;

    Ok(rows.iter().map(RoomResource::from).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_null_room_clears_the_assignment_and_an_absent_one_leaves_it() {
        let cleared: DevicePatch = serde_json::from_str(r#"{"roomId":null}"#).unwrap();
        assert_eq!(cleared.room_id, Some(None));
        let untouched: DevicePatch = serde_json::from_str(r#"{"name":"Lamp"}"#).unwrap();
        assert_eq!(untouched.room_id, None);
        let assigned: DevicePatch = serde_json::from_str(r#"{"roomId":"r"}"#).unwrap();
        assert_eq!(assigned.room_id, Some(Some("r".into())));
    }

    #[test]
    fn a_room_deletion_needs_a_destination_other_than_itself() {
        let room = Uuid::new_v4();
        let other = Uuid::new_v4();
        assert_eq!(
            parse_room_deletion(&room.to_string(), Some(&other.to_string())),
            Ok((room, Some(other)))
        );
        assert_eq!(
            parse_room_deletion(&room.to_string(), None),
            Ok((room, None)),
            "null is No Room"
        );
        assert_eq!(
            parse_room_deletion(&room.to_string(), Some(&room.to_string())),
            Err(SetupError::InvalidDestination)
        );
        assert_eq!(
            parse_room_deletion(&room.to_string(), Some("garage")),
            Err(SetupError::InvalidRoom)
        );
        assert_eq!(
            parse_room_deletion("garage", None),
            Err(SetupError::InvalidId)
        );
    }

    #[test]
    fn a_room_deletion_is_one_audit_entry_naming_the_room_and_destination() {
        let room_id = Uuid::new_v4();
        let destination = Uuid::new_v4();
        let audit = room_deletion_audit(
            Some("user-1".into()),
            &RoomMove {
                room_id,
                room_name: "Garage".into(),
                destination: Some(destination),
                devices_moved: 2,
                components_moved: 1,
            },
        );
        assert_eq!(audit.kind, AuditKind::RoomDeletion);
        assert_eq!(audit.actor_user_id.as_deref(), Some("user-1"));
        assert_eq!(
            audit.detail,
            serde_json::json!({
                "roomId": room_id,
                "roomName": "Garage",
                "destinationRoomId": destination,
                "devicesMoved": 2,
                "componentsMoved": 1,
            })
        );
        let to_no_room = room_deletion_audit(
            None,
            &RoomMove {
                room_id,
                room_name: "Garage".into(),
                destination: None,
                devices_moved: 0,
                components_moved: 0,
            },
        );
        assert_eq!(
            to_no_room.detail["destinationRoomId"],
            serde_json::Value::Null
        );
        assert!(
            to_no_room.summary.contains("No Room"),
            "{}",
            to_no_room.summary
        );
    }

    #[test]
    fn a_component_must_be_exposed_by_its_device() {
        use crate::capabilities::{DeviceIdentity, PhysicalScope};
        let strip = DeviceIdentity::new("matter", "strip-1").unwrap();
        let other = DeviceIdentity::new("matter", "strip-2").unwrap();
        let scopes = [
            (strip.clone(), PhysicalScope::Device),
            (
                strip.clone(),
                PhysicalScope::Component {
                    component_id: "l1".into(),
                },
            ),
            (
                other.clone(),
                PhysicalScope::Component {
                    component_id: "l2".into(),
                },
            ),
        ];
        let exposes =
            |id: &str| device_exposes_component(scopes.iter().map(|(d, s)| (d, s)), &strip, id);
        assert!(exposes("l1"));
        assert!(!exposes("l2"), "another Device's Component");
        assert!(!exposes("l9"));
    }

    #[test]
    fn rejections_map_to_stable_codes_and_statuses() {
        let unauthenticated = Error::from(SetupError::Unauthenticated);
        assert_eq!(unauthenticated.kind, ErrorKind::Unauthorized);
        assert_eq!(unauthenticated.code, "unauthorized");
        let forbidden = Error::from(SetupError::Forbidden);
        assert_eq!(forbidden.kind, ErrorKind::Forbidden);
        assert_eq!(forbidden.code, "inactive_membership");
    }

    #[test]
    fn already_gone_matches_completed_removal_only() {
        assert!(remove_already_gone("Device not found"));
        assert!(remove_already_gone("already removed"));
        assert!(!remove_already_gone("removal already in progress"));
        assert!(!remove_already_gone("the device is already joining"));
    }

    #[test]
    fn names_are_trimmed_and_must_fit_the_column() {
        assert_eq!(parse_name("  Kitchen  "), Ok("Kitchen".to_string()));
        assert_eq!(parse_name("   "), Err(SetupError::InvalidName));
        assert_eq!(parse_name(&"x".repeat(256)), Err(SetupError::InvalidName));
        assert_eq!(parse_name(&"é".repeat(255)), Ok("é".repeat(255)));
    }

    #[test]
    fn room_targets_accept_a_room_id_or_no_room() {
        let id = uuid::Uuid::new_v4();
        assert_eq!(parse_room_target(None), Ok(None));
        assert_eq!(parse_room_target(Some("")), Ok(None));
        assert_eq!(parse_room_target(Some(&id.to_string())), Ok(Some(id)));
        assert_eq!(
            parse_room_target(Some("kitchen")),
            Err(SetupError::InvalidRoom)
        );
    }

    #[test]
    fn component_ids_are_trimmed_and_bounded() {
        assert_eq!(parse_component_id(" outlet-1 "), Ok("outlet-1".to_string()));
        assert_eq!(parse_component_id(" "), Err(SetupError::InvalidComponent));
        assert_eq!(
            parse_component_id(&"c".repeat(256)),
            Err(SetupError::InvalidComponent)
        );
    }

    #[test]
    fn setup_failures_keep_their_wire_codes() {
        for (error, status, code) in [
            (
                SetupError::InvalidName,
                ErrorKind::BadRequest,
                "invalid_name",
            ),
            (SetupError::InvalidId, ErrorKind::BadRequest, "invalid_id"),
            (
                SetupError::InvalidRoom,
                ErrorKind::BadRequest,
                "invalid_room",
            ),
            (
                SetupError::InvalidComponent,
                ErrorKind::BadRequest,
                "invalid_component",
            ),
            (SetupError::EmptyPatch, ErrorKind::BadRequest, "empty_patch"),
            (
                SetupError::DeviceNotFound,
                ErrorKind::NotFound,
                "device_not_found",
            ),
            (
                SetupError::RoomNotFound,
                ErrorKind::NotFound,
                "room_not_found",
            ),
            (
                SetupError::InvalidDestination,
                ErrorKind::BadRequest,
                "invalid_destination",
            ),
            (
                SetupError::DestinationNotFound,
                ErrorKind::NotFound,
                "destination_not_found",
            ),
            (
                SetupError::ComponentNotFound,
                ErrorKind::NotFound,
                "component_not_found",
            ),
            (
                SetupError::AdapterUnavailable("down".into()),
                ErrorKind::ServiceUnavailable,
                "mqtt_error",
            ),
            (
                SetupError::RemoveFailed("busy".into()),
                ErrorKind::ServiceUnavailable,
                "device_remove_failed",
            ),
            (
                SetupError::Internal("boom".into()),
                ErrorKind::Internal,
                "internal_error",
            ),
        ] {
            let api = Error::from(error);
            assert_eq!((api.kind, api.code.as_str()), (status, code));
        }
    }
}
