//! PostgreSQL storage for Device and Room setup: Device tombstones
//! (ADR-0017), Component Room assignments, and Room deletion that moves the
//! Room's contents to a destination.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use diesel::pg::PgConnection;
use diesel::prelude::*;
use uuid::Uuid;

use crate::audit::{self, AuditWrite};
use crate::db::models::Device;
use crate::db::schema::{component_rooms, device_tombstones, devices, rooms};
use crate::devices::DeviceType;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoomDeletion {
    Deleted(RoomMove),
    NotFound,
    /// The destination is the Room being deleted.
    DestinationIsRoom,
    /// The destination Room does not exist.
    DestinationNotFound,
}

/// What a Room deletion moved, and where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RoomMove {
    pub(crate) room_id: Uuid,
    pub(crate) room_name: String,
    /// `None` is No Room.
    pub(crate) destination: Option<Uuid>,
    pub(crate) devices_moved: usize,
    pub(crate) components_moved: usize,
}

#[derive(Debug, Clone, PartialEq, Queryable, Selectable)]
#[diesel(table_name = device_tombstones)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub(crate) struct DeviceTombstone {
    pub(crate) device_id: Uuid,
    pub(crate) protocol: String,
    pub(crate) external_id: String,
    pub(crate) friendly_name: String,
    #[diesel(deserialize_as = String)]
    pub(crate) device_type: DeviceType,
    pub(crate) model: Option<String>,
    pub(crate) room_id: Option<Uuid>,
    pub(crate) component_rooms: serde_json::Value,
    pub(crate) removed_at: DateTime<Utc>,
}

pub(crate) fn room_exists(conn: &mut PgConnection, room_id: Uuid) -> QueryResult<bool> {
    diesel::select(diesel::dsl::exists(
        rooms::table.filter(rooms::id.eq(room_id)),
    ))
    .get_result(conn)
}

/// `None` clears the assignment so the Component inherits its Device's Room.
pub(crate) fn set_component_room(
    conn: &mut PgConnection,
    device_id: Uuid,
    component_id: &str,
    room_id: Option<Uuid>,
) -> QueryResult<()> {
    let assignment = component_rooms::table
        .filter(component_rooms::device_id.eq(device_id))
        .filter(component_rooms::component_id.eq(component_id));
    match room_id {
        None => {
            diesel::delete(assignment).execute(conn)?;
        }
        Some(room_id) => {
            diesel::insert_into(component_rooms::table)
                .values((
                    component_rooms::device_id.eq(device_id),
                    component_rooms::component_id.eq(component_id),
                    component_rooms::room_id.eq(room_id),
                ))
                .on_conflict((component_rooms::device_id, component_rooms::component_id))
                .do_update()
                .set(component_rooms::room_id.eq(room_id))
                .execute(conn)?;
        }
    }
    Ok(())
}

/// Component Room assignments for every Device, keyed by Device ID.
pub(crate) fn load_component_rooms(
    conn: &mut PgConnection,
) -> QueryResult<BTreeMap<Uuid, BTreeMap<String, Uuid>>> {
    let rows = component_rooms::table
        .select((
            component_rooms::device_id,
            component_rooms::component_id,
            component_rooms::room_id,
        ))
        .load::<(Uuid, String, Uuid)>(conn)?;
    let mut by_device: BTreeMap<Uuid, BTreeMap<String, Uuid>> = BTreeMap::new();
    for (device_id, component_id, room_id) in rows {
        by_device
            .entry(device_id)
            .or_default()
            .insert(component_id, room_id);
    }
    Ok(by_device)
}

/// Ends the Device's active identity and keeps its identity and metadata as
/// a Device tombstone. Returns the tombstone, or `None` when no such Device.
pub(crate) fn tombstone_and_delete_device(
    conn: &mut PgConnection,
    device_id: Uuid,
    removed_at: DateTime<Utc>,
) -> QueryResult<Option<DeviceTombstone>> {
    conn.transaction(|conn| {
        let Some(device) = devices::table
            .filter(devices::id.eq(device_id))
            .select(Device::as_select())
            .for_update()
            .first::<Device>(conn)
            .optional()?
        else {
            return Ok(None);
        };
        let components: serde_json::Map<String, serde_json::Value> = component_rooms::table
            .filter(component_rooms::device_id.eq(device_id))
            .select((component_rooms::component_id, component_rooms::room_id))
            .load::<(String, Uuid)>(conn)?
            .into_iter()
            .map(|(component_id, room_id)| (component_id, room_id.to_string().into()))
            .collect();
        let tombstone = DeviceTombstone {
            device_id,
            protocol: device.protocol,
            external_id: device.external_id,
            friendly_name: device.friendly_name,
            device_type: DeviceType::parse(&device.device_type),
            model: device.model,
            room_id: device.room_id,
            component_rooms: serde_json::Value::Object(components),
            removed_at,
        };
        diesel::insert_into(device_tombstones::table)
            .values((
                device_tombstones::device_id.eq(tombstone.device_id),
                device_tombstones::protocol.eq(&tombstone.protocol),
                device_tombstones::external_id.eq(&tombstone.external_id),
                device_tombstones::friendly_name.eq(&tombstone.friendly_name),
                device_tombstones::device_type.eq(tombstone.device_type.as_str()),
                device_tombstones::model.eq(&tombstone.model),
                device_tombstones::room_id.eq(tombstone.room_id),
                device_tombstones::component_rooms.eq(&tombstone.component_rooms),
                device_tombstones::removed_at.eq(tombstone.removed_at),
            ))
            .execute(conn)?;
        diesel::delete(devices::table.filter(devices::id.eq(device_id))).execute(conn)?;
        Ok(Some(tombstone))
    })
}

/// In one transaction: moves every Device in the Room, and every Component
/// explicitly assigned to it, to `destination` (`None` is No Room), writes the
/// Audit log entry that `audit` builds, and deletes the Room. Nothing changes
/// unless every step succeeds.
///
/// `component_rooms.room_id` is not nullable, so a Component moving to No Room
/// loses its explicit assignment and follows its Device's Room again.
pub(crate) fn delete_room_moving_contents(
    conn: &mut PgConnection,
    room_id: Uuid,
    destination: Option<Uuid>,
    audit: impl FnOnce(&RoomMove) -> AuditWrite,
) -> QueryResult<RoomDeletion> {
    if destination == Some(room_id) {
        return Ok(RoomDeletion::DestinationIsRoom);
    }
    conn.transaction(|conn| {
        let Some(room_name) = rooms::table
            .filter(rooms::id.eq(room_id))
            .select(rooms::name)
            .for_update()
            .first::<String>(conn)
            .optional()?
        else {
            return Ok(RoomDeletion::NotFound);
        };
        if let Some(destination) = destination {
            // Keep the destination from being deleted while contents move in.
            let present = rooms::table
                .filter(rooms::id.eq(destination))
                .select(rooms::id)
                .for_share()
                .first::<Uuid>(conn)
                .optional()?;
            if present.is_none() {
                return Ok(RoomDeletion::DestinationNotFound);
            }
        }
        let devices_moved = diesel::update(devices::table.filter(devices::room_id.eq(room_id)))
            .set((
                devices::room_id.eq(destination),
                devices::updated_at.eq(Utc::now()),
            ))
            .execute(conn)?;
        let assigned = component_rooms::table.filter(component_rooms::room_id.eq(room_id));
        let components_moved = match destination {
            Some(destination) => diesel::update(assigned)
                .set(component_rooms::room_id.eq(destination))
                .execute(conn)?,
            None => diesel::delete(assigned).execute(conn)?,
        };
        let moved = RoomMove {
            room_id,
            room_name,
            destination,
            devices_moved,
            components_moved,
        };
        audit::insert_on(conn, &audit(&moved))?;
        diesel::delete(rooms::table.filter(rooms::id.eq(room_id))).execute(conn)?;
        Ok(RoomDeletion::Deleted(moved))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::models::{NewDevice, NewRoom, Room};

    /// Runs `test` on a connection to the isolated test database.
    async fn on_test_database(test: impl FnOnce(&mut PgConnection) + Send + 'static) {
        let conn = nemu_db::test_pool()
            .get()
            .await
            .expect("connect to the isolated test database");
        if let Err(deadpool_diesel::InteractError::Panic(panic)) = conn.interact(test).await {
            std::panic::resume_unwind(panic);
        }
    }

    fn insert_room(conn: &mut PgConnection, name: &str) -> Uuid {
        diesel::insert_into(rooms::table)
            .values(NewRoom {
                name,
                sort_order: 0,
            })
            .returning(Room::as_returning())
            .get_result::<Room>(conn)
            .unwrap()
            .id
    }

    fn insert_device(conn: &mut PgConnection, room_id: Option<Uuid>) -> Device {
        let external_id = format!("0x{}", &Uuid::new_v4().simple().to_string()[..16]);
        let device = diesel::insert_into(devices::table)
            .values(NewDevice {
                external_id: &external_id,
                protocol: "zigbee",
                friendly_name: "Desk lamp",
                device_type: "light",
                model: Some("LED1623G12"),
                enabled: true,
            })
            .returning(Device::as_returning())
            .get_result::<Device>(conn)
            .unwrap();
        diesel::update(devices::table.filter(devices::id.eq(device.id)))
            .set(devices::room_id.eq(room_id))
            .returning(Device::as_returning())
            .get_result::<Device>(conn)
            .unwrap()
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn removing_a_device_keeps_a_device_tombstone() {
        on_test_database(|conn| {
            let room = insert_room(conn, "Study");
            let other_room = insert_room(conn, "Hall");
            let device = insert_device(conn, Some(room));
            set_component_room(conn, device.id, "l2", Some(other_room)).unwrap();
            let removed_at = Utc::now();

            let tombstone = tombstone_and_delete_device(conn, device.id, removed_at)
                .unwrap()
                .expect("tombstone");

            let remaining = devices::table
                .filter(devices::id.eq(device.id))
                .count()
                .get_result::<i64>(conn)
                .unwrap();
            assert_eq!(remaining, 0, "the active Device is gone");
            let stored = device_tombstones::table
                .filter(device_tombstones::device_id.eq(device.id))
                .select(DeviceTombstone::as_select())
                .get_result::<DeviceTombstone>(conn)
                .unwrap();
            assert_eq!(stored.external_id, device.external_id);
            assert_eq!(stored.protocol, "zigbee");
            assert_eq!(stored.friendly_name, "Desk lamp");
            assert_eq!(stored.model.as_deref(), Some("LED1623G12"));
            assert_eq!(stored.room_id, Some(room));
            assert_eq!(
                stored.component_rooms,
                serde_json::json!({ "l2": other_room.to_string() })
            );
            assert_eq!(tombstone.device_id, device.id);
            assert!(
                !load_component_rooms(conn).unwrap().contains_key(&device.id),
                "Component assignments end with the active Device"
            );
            assert_eq!(
                tombstone_and_delete_device(conn, device.id, removed_at).unwrap(),
                None
            );
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_tombstone_keeps_an_unrecognised_stored_device_type_as_other() {
        on_test_database(|conn| {
            let device = insert_device(conn, None);
            diesel::update(devices::table.filter(devices::id.eq(device.id)))
                .set(devices::device_type.eq("Router"))
                .execute(conn)
                .unwrap();

            let tombstone = tombstone_and_delete_device(conn, device.id, Utc::now())
                .unwrap()
                .expect("tombstone");

            let stored = device_tombstones::table
                .filter(device_tombstones::device_id.eq(device.id))
                .select(device_tombstones::device_type)
                .get_result::<String>(conn)
                .unwrap();
            assert_eq!(stored, "other");
            assert_eq!(tombstone.device_type, DeviceType::Other);
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn component_room_assignments_override_and_clear() {
        on_test_database(|conn| {
            let room = insert_room(conn, "Lounge");
            let device = insert_device(conn, None);

            set_component_room(conn, device.id, "outlet-1", Some(room)).unwrap();
            assert_eq!(
                load_component_rooms(conn).unwrap().get(&device.id),
                Some(&BTreeMap::from([("outlet-1".to_string(), room)]))
            );
            set_component_room(conn, device.id, "outlet-1", None).unwrap();
            assert!(!load_component_rooms(conn).unwrap().contains_key(&device.id));
            assert!(room_exists(conn, room).unwrap());
            assert!(!room_exists(conn, Uuid::new_v4()).unwrap());
        })
        .await;
    }

    fn room_deletion_audits(conn: &mut PgConnection, room_id: Uuid) -> Vec<serde_json::Value> {
        use crate::db::schema::audit_records;
        audit_records::table
            .filter(audit_records::kind.eq(crate::audit::AuditKind::RoomDeletion.as_str()))
            .select(audit_records::detail)
            .load::<serde_json::Value>(conn)
            .unwrap()
            .into_iter()
            .filter(|detail| detail["roomId"] == serde_json::json!(room_id))
            .collect()
    }

    fn device_room(conn: &mut PgConnection, device_id: Uuid) -> Option<Uuid> {
        devices::table
            .filter(devices::id.eq(device_id))
            .select(devices::room_id)
            .get_result(conn)
            .unwrap()
    }

    fn audit_for(moved: &RoomMove) -> AuditWrite {
        crate::setup::room_deletion_audit(Some("user-1".into()), moved)
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn deleting_a_room_moves_its_devices_and_components_to_another_room() {
        on_test_database(|conn| {
            let room = insert_room(conn, "Garage");
            let destination = insert_room(conn, "Hall");
            let elsewhere = insert_room(conn, "Study");
            let lamp = insert_device(conn, Some(room));
            let fan = insert_device(conn, Some(room));
            let strip = insert_device(conn, Some(elsewhere));
            set_component_room(conn, strip.id, "l1", Some(room)).unwrap();
            set_component_room(conn, strip.id, "l2", Some(elsewhere)).unwrap();

            let deletion =
                delete_room_moving_contents(conn, room, Some(destination), audit_for).unwrap();

            assert_eq!(
                deletion,
                RoomDeletion::Deleted(RoomMove {
                    room_id: room,
                    room_name: "Garage".into(),
                    destination: Some(destination),
                    devices_moved: 2,
                    components_moved: 1,
                })
            );
            assert!(!room_exists(conn, room).unwrap(), "the Room is gone");
            assert_eq!(device_room(conn, lamp.id), Some(destination));
            assert_eq!(device_room(conn, fan.id), Some(destination));
            assert_eq!(device_room(conn, strip.id), Some(elsewhere));
            assert_eq!(
                load_component_rooms(conn).unwrap().get(&strip.id),
                Some(&BTreeMap::from([
                    ("l1".to_string(), destination),
                    ("l2".to_string(), elsewhere),
                ]))
            );
            let audits = room_deletion_audits(conn, room);
            assert_eq!(audits.len(), 1, "exactly one Audit log entry");
            assert_eq!(
                audits[0]["destinationRoomId"],
                serde_json::json!(destination)
            );
            assert_eq!(audits[0]["devicesMoved"], 2);
            assert_eq!(audits[0]["componentsMoved"], 1);
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn deleting_a_room_to_no_room_unassigns_its_devices_and_components() {
        on_test_database(|conn| {
            let room = insert_room(conn, "Attic");
            let elsewhere = insert_room(conn, "Porch");
            let lamp = insert_device(conn, Some(room));
            let strip = insert_device(conn, Some(elsewhere));
            set_component_room(conn, strip.id, "l1", Some(room)).unwrap();

            let deletion = delete_room_moving_contents(conn, room, None, audit_for).unwrap();

            assert!(matches!(
                deletion,
                RoomDeletion::Deleted(RoomMove {
                    destination: None,
                    devices_moved: 1,
                    components_moved: 1,
                    ..
                })
            ));
            assert!(!room_exists(conn, room).unwrap());
            assert_eq!(device_room(conn, lamp.id), None);
            assert!(
                !load_component_rooms(conn).unwrap().contains_key(&strip.id),
                "the Component follows its Device's Room again"
            );
            let audits = room_deletion_audits(conn, room);
            assert_eq!(audits.len(), 1);
            assert_eq!(audits[0]["destinationRoomId"], serde_json::Value::Null);
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn deleting_a_room_to_an_invalid_destination_changes_nothing() {
        on_test_database(|conn| {
            let room = insert_room(conn, "Cellar");
            let elsewhere = insert_room(conn, "Loft");
            let lamp = insert_device(conn, Some(room));
            let strip = insert_device(conn, Some(elsewhere));
            set_component_room(conn, strip.id, "l1", Some(room)).unwrap();

            assert_eq!(
                delete_room_moving_contents(conn, room, Some(room), audit_for).unwrap(),
                RoomDeletion::DestinationIsRoom
            );
            assert_eq!(
                delete_room_moving_contents(conn, room, Some(Uuid::new_v4()), audit_for).unwrap(),
                RoomDeletion::DestinationNotFound
            );

            assert!(room_exists(conn, room).unwrap(), "the Room remains");
            assert_eq!(device_room(conn, lamp.id), Some(room));
            assert_eq!(
                load_component_rooms(conn).unwrap().get(&strip.id),
                Some(&BTreeMap::from([("l1".to_string(), room)]))
            );
            assert!(room_deletion_audits(conn, room).is_empty());
            assert_eq!(
                delete_room_moving_contents(conn, Uuid::new_v4(), None, audit_for).unwrap(),
                RoomDeletion::NotFound
            );
        })
        .await;
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_device_type_migration_rewrites_stored_types_onto_the_list() {
        on_test_database(|conn| {
            use diesel::connection::SimpleConnection;

            let device_with = |conn: &mut PgConnection, device_type: &str| {
                let device = insert_device(conn, None);
                diesel::update(devices::table.filter(devices::id.eq(device.id)))
                    .set(devices::device_type.eq(device_type))
                    .execute(conn)
                    .unwrap();
                device.id
            };
            let tombstone_with = |conn: &mut PgConnection, device_type: &str| {
                let id = insert_device(conn, None).id;
                tombstone_and_delete_device(conn, id, Utc::now()).unwrap();
                diesel::update(
                    device_tombstones::table.filter(device_tombstones::device_id.eq(id)),
                )
                .set(device_tombstones::device_type.eq(device_type))
                .execute(conn)
                .unwrap();
                id
            };
            let devices_before = [
                (device_with(conn, "Router"), "other"),
                (device_with(conn, "enddevice"), "other"),
                (device_with(conn, "unknown"), "other"),
                (device_with(conn, "Light"), "light"),
                (device_with(conn, "occupancy"), "occupancy"),
            ];
            let tombstones_before = [
                (tombstone_with(conn, "Coordinator"), "other"),
                (tombstone_with(conn, "EndDevice"), "other"),
                (tombstone_with(conn, "strip"), "strip"),
            ];

            conn.batch_execute(include_str!(
                "../../../db/migrations/2026-11-30-000002-0000_device_type_list/up.sql"
            ))
            .unwrap();

            for (id, expected) in devices_before {
                let stored = devices::table
                    .filter(devices::id.eq(id))
                    .select(devices::device_type)
                    .get_result::<String>(conn)
                    .unwrap();
                assert_eq!(stored, expected);
            }
            for (id, expected) in tombstones_before {
                let stored = device_tombstones::table
                    .filter(device_tombstones::device_id.eq(id))
                    .select(device_tombstones::device_type)
                    .get_result::<String>(conn)
                    .unwrap();
                assert_eq!(stored, expected);
            }
        })
        .await;
    }
}
