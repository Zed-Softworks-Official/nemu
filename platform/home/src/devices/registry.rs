use chrono::Utc;
use diesel::dsl::case_when;
use diesel::prelude::*;
use diesel::sql_types::Bool;
use diesel::upsert::excluded;
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{info, warn};
use uuid::Uuid;

use crate::db::models::{Device, NewDevice, UpdateDevice};
use crate::db::schema::devices;
use crate::devices::setup_store;
use crate::devices::{DeviceDescriptor, DeviceLimits, DeviceType, Protocol};
use crate::diagnostics::{self, DiagnosticKind, DiagnosticWrite};
use crate::events::{DeviceEvent, DeviceResource};
use crate::state::{DbPool, Home};

type BridgeKey = (String, String); // (protocol, external_id or friendly_name)

fn key(protocol: &str, id: &str) -> BridgeKey {
    (protocol.to_string(), id.to_string())
}

/// In-memory index over Postgres devices, keyed by (protocol, external id) and
/// (protocol, friendly name). External id is the bridge-scoped identity: z2m
/// ieee address for Zigbee, matter node id (`nodeId` for strips and single
/// endpoints, `nodeId:endpoint` when a node is still split) for Matter.
#[derive(Debug, Default)]
pub struct DeviceRegistry {
    by_external: RwLock<HashMap<BridgeKey, Uuid>>,
    by_name: RwLock<HashMap<BridgeKey, Uuid>>,
    by_id: RwLock<HashMap<Uuid, Device>>,
    /// Component Room assignments that differ from the Device's Room.
    component_rooms: RwLock<HashMap<Uuid, BTreeMap<String, Uuid>>>,
    /// Value limits from each bridge's inventory. Rebuilt on every sync.
    limits: RwLock<HashMap<Uuid, DeviceLimits>>,
}

impl DeviceRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn load_from_db(&self, pool: &DbPool) -> Result<(), String> {
        let conn = pool.get().await.map_err(|e| e.to_string())?;
        let (rows, component_rooms) = conn
            .interact(|conn| {
                let rows = devices::table
                    .select(Device::as_select())
                    .load::<Device>(conn)?;
                let component_rooms = setup_store::load_component_rooms(conn)?;
                Ok::<_, diesel::result::Error>((rows, component_rooms))
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;

        let mut by_external = HashMap::new();
        let mut by_name = HashMap::new();
        let mut by_id = HashMap::new();
        for device in rows {
            by_external.insert(key(&device.protocol, &device.external_id), device.id);
            by_name.insert(key(&device.protocol, &device.friendly_name), device.id);
            by_id.insert(device.id, device);
        }

        *self.by_external.write().await = by_external;
        *self.by_name.write().await = by_name;
        *self.by_id.write().await = by_id;
        *self.component_rooms.write().await = component_rooms.into_iter().collect();
        Ok(())
    }

    /// Assign a Component to a Room, or clear it to inherit the Device's Room.
    pub(crate) async fn set_component_room(
        &self,
        pool: &DbPool,
        device_id: Uuid,
        component_id: String,
        room_id: Option<Uuid>,
    ) -> Result<(), String> {
        let conn = pool.get().await.map_err(|e| e.to_string())?;
        let stored_id = component_id.clone();
        conn.interact(move |conn| {
            setup_store::set_component_room(conn, device_id, &stored_id, room_id)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;

        let mut cache = self.component_rooms.write().await;
        match room_id {
            Some(room_id) => {
                cache
                    .entry(device_id)
                    .or_default()
                    .insert(component_id, room_id);
            }
            None => {
                if let Some(rooms) = cache.get_mut(&device_id) {
                    rooms.remove(&component_id);
                    if rooms.is_empty() {
                        cache.remove(&device_id);
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn get(&self, id: Uuid) -> Option<Device> {
        self.by_id.read().await.get(&id).cloned()
    }

    pub async fn get_by_external(&self, protocol: Protocol, external_id: &str) -> Option<Device> {
        let id = self
            .by_external
            .read()
            .await
            .get(&key(protocol.as_str(), external_id))
            .copied()?;
        self.get(id).await
    }

    pub async fn get_by_name(&self, protocol: Protocol, name: &str) -> Option<Device> {
        let id = self
            .by_name
            .read()
            .await
            .get(&key(protocol.as_str(), name))
            .copied()?;
        self.get(id).await
    }

    pub async fn list(&self) -> Vec<Device> {
        self.by_id.read().await.values().cloned().collect()
    }

    pub async fn list_by_room(&self, room_id: Uuid) -> Vec<Device> {
        self.by_id
            .read()
            .await
            .values()
            .filter(|d| d.room_id == Some(room_id))
            .cloned()
            .collect()
    }

    async fn put(&self, device: Device) {
        let mut by_external = self.by_external.write().await;
        let mut by_name = self.by_name.write().await;
        let mut by_id = self.by_id.write().await;

        if let Some(old) = by_id.get(&device.id) {
            by_external.remove(&key(&old.protocol, &old.external_id));
            by_name.remove(&key(&old.protocol, &old.friendly_name));
        }

        by_external.insert(key(&device.protocol, &device.external_id), device.id);
        by_name.insert(key(&device.protocol, &device.friendly_name), device.id);
        by_id.insert(device.id, device);
    }

    async fn remove_id(&self, id: Uuid) -> Option<Device> {
        let mut by_external = self.by_external.write().await;
        let mut by_name = self.by_name.write().await;
        let mut by_id = self.by_id.write().await;
        let device = by_id.remove(&id)?;
        by_external.remove(&key(&device.protocol, &device.external_id));
        by_name.remove(&key(&device.protocol, &device.friendly_name));
        Some(device)
    }

    /// Sync registry from a full `bridge/devices` payload of one bridge.
    /// Removals are scoped to `protocol` so a Matter inventory sync can never
    /// delete Zigbee rows (and vice versa).
    pub async fn sync_from_bridge(
        self: &Arc<Self>,
        state: &Home,
        protocol: Protocol,
        descriptors: &[DeviceDescriptor],
    ) -> Result<(), String> {
        let pool = &state.db;
        let now = Utc::now();

        let mut seen_external = HashSet::new();
        let mut upserted = Vec::new();

        for desc in descriptors {
            seen_external.insert(desc.external_id.clone());

            let conn = pool.get().await.map_err(|e| e.to_string())?;
            let external = desc.external_id.clone();
            let friendly = desc.friendly_name.clone();
            let device_type = desc.device_type.as_str();
            let model_owned = desc.model.clone();

            let device = conn
                .interact(move |conn| {
                    diesel::insert_into(devices::table)
                        .values(NewDevice {
                            external_id: &external,
                            protocol: protocol.as_str(),
                            friendly_name: &friendly,
                            device_type,
                            model: model_owned.as_deref(),
                            enabled: true,
                        })
                        .on_conflict((devices::protocol, devices::external_id))
                        .do_update()
                        .set((
                            devices::friendly_name.eq(excluded(devices::friendly_name)),
                            devices::device_type.eq(excluded(devices::device_type)),
                            devices::model.eq(excluded(devices::model)),
                            devices::updated_at.eq(now),
                        ))
                        .returning(Device::as_returning())
                        .get_result::<Device>(conn)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;

            upserted.push((device, desc.limits.clone()));
        }

        for (device, limits) in upserted {
            self.put(device.clone()).await;
            self.limits.write().await.insert(device.id, limits);
            // Present on the mesh until availability (or missing state refresh) says otherwise.
            state.state_cache.set_online_if_unknown(device.id, true);
        }

        let existing: Vec<Device> = self
            .list()
            .await
            .into_iter()
            .filter(|device| device.protocol == protocol.as_str())
            .collect();
        if !should_apply_bridge_removals(existing.len(), seen_external.len()) {
            warn!(
                protocol = %protocol,
                existing = existing.len(),
                seen = seen_external.len(),
                "skipping registry removals; bridge/devices looks incomplete"
            );
            return Ok(());
        }

        // Remove devices of this bridge no longer present in its inventory.
        for device in existing {
            if !seen_external.contains(&device.external_id) {
                let id = device.id;
                let conn = pool.get().await.map_err(|e| e.to_string())?;
                // Keep a Device tombstone (ADR-0017) while ending the active identity.
                conn.interact(move |conn| setup_store::tombstone_and_delete_device(conn, id, now))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;

                let capability_device = crate::capabilities::DeviceIdentity {
                    protocol: protocol.as_str().into(),
                    external_id: device.external_id.clone(),
                };
                state.capabilities.mark_device_unavailable(
                    &capability_device,
                    crate::capabilities::UnavailableReason::MissingInventory,
                    now,
                );
                self.forget_tombstoned(state, &device).await;
                info!(protocol = %protocol, external_id = %device.external_id, "removed device missing from bridge/devices");
            }
        }

        Ok(())
    }

    pub async fn upsert_from_join(
        self: &Arc<Self>,
        state: &Home,
        protocol: Protocol,
        external_id: &str,
        friendly_name: &str,
        device_type: Option<DeviceType>,
        model: Option<&str>,
    ) -> Result<Device, String> {
        let pool = &state.db;
        let now = Utc::now();
        let external_owned = external_id.to_string();
        let name_owned = friendly_name.to_string();
        let keeps_stored_type = device_type.is_none();
        let device_type = device_type.unwrap_or(DeviceType::Other).as_str();
        let model_owned = model.map(str::to_string);

        let conn = pool.get().await.map_err(|e| e.to_string())?;
        let device = conn
            .interact(move |conn| {
                diesel::insert_into(devices::table)
                    .values(NewDevice {
                        external_id: &external_owned,
                        protocol: protocol.as_str(),
                        friendly_name: &name_owned,
                        device_type,
                        model: model_owned.as_deref(),
                        enabled: true,
                    })
                    .on_conflict((devices::protocol, devices::external_id))
                    .do_update()
                    .set((
                        devices::friendly_name.eq(excluded(devices::friendly_name)),
                        devices::device_type.eq(case_when(
                            keeps_stored_type.into_sql::<Bool>(),
                            devices::device_type,
                        )
                        .otherwise(excluded(devices::device_type))),
                        devices::model.eq(excluded(devices::model)),
                        devices::updated_at.eq(now),
                    ))
                    .returning(Device::as_returning())
                    .get_result::<Device>(conn)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;

        self.put(device.clone()).await;

        if let Err(error) = diagnostics::record(
            pool,
            DiagnosticWrite {
                kind: DiagnosticKind::AdapterEvent,
                device_id: Some(device.id),
                payload: json!({
                    "event": "joined",
                    "protocol": protocol.as_str(),
                    "externalId": external_id,
                }),
                received_at: now,
            },
        )
        .await
        {
            warn!(%error, "failed to record device join diagnostic");
        }

        Ok(device)
    }

    pub async fn mark_left(
        self: &Arc<Self>,
        state: &Home,
        protocol: Protocol,
        external_id: &str,
    ) -> Result<Option<Device>, String> {
        let Some(device) = self.get_by_external(protocol, external_id).await else {
            return Ok(None);
        };
        let id = device.id;
        let pool = &state.db;

        // Keep a Device tombstone (ADR-0017) while ending the active identity.
        // If that fails the Device is still stored, so it stays in the
        // registry and the caller learns of the failure.
        let removed_at = Utc::now();
        pool.get()
            .await
            .map_err(|error| format!("failed to tombstone Device {id}: {error}"))?
            .interact(move |conn| setup_store::tombstone_and_delete_device(conn, id, removed_at))
            .await
            .map_err(|error| format!("failed to tombstone Device {id}: {error}"))?
            .map_err(|error| format!("failed to tombstone Device {id}: {error}"))?;

        let capability_device = crate::capabilities::DeviceIdentity {
            protocol: protocol.as_str().into(),
            external_id: external_id.into(),
        };
        if let Err(error) = state
            .capabilities
            .tombstone_device(&capability_device, Utc::now())
            .await
        {
            warn!(%protocol, %external_id, %error, "failed to tombstone Device Capabilities");
        }
        let removed = self.forget_tombstoned(state, &device).await;
        if let Err(error) = diagnostics::record(
            pool,
            DiagnosticWrite {
                kind: DiagnosticKind::AdapterEvent,
                device_id: Some(id),
                payload: json!({
                    "event": "left",
                    "protocol": protocol.as_str(),
                    "externalId": external_id,
                }),
                received_at: Utc::now(),
            },
        )
        .await
        {
            warn!(%error, "failed to record device leave diagnostic");
        }
        Ok(removed)
    }

    /// After a Device became a tombstone (ADR-0017), however it left: drops
    /// it from memory, flags the Automations that name it (story 46) and
    /// announces that it left. Returns what the registry held.
    async fn forget_tombstoned(&self, state: &Home, device: &Device) -> Option<Device> {
        let id = device.id;
        let removed = self.remove_id(id).await;
        self.component_rooms.write().await.remove(&id);
        self.limits.write().await.remove(&id);
        state.state_cache.remove(id);
        if let Err(error) =
            crate::automations::needs_attention::device_removed(state, id, &device.friendly_name)
                .await
        {
            warn!(?error, %id, "failed to mark Automations that name a removed Device");
        }
        state.emit(DeviceEvent::DeviceLeft {
            device_id: id.to_string(),
        });
        removed
    }

    pub(crate) async fn update_device(
        &self,
        pool: &DbPool,
        id: Uuid,
        update: UpdateDevice,
    ) -> Result<Device, String> {
        let conn = pool.get().await.map_err(|e| e.to_string())?;
        let mut update = update;
        update.updated_at = Some(Utc::now());

        let device = conn
            .interact(move |conn| {
                diesel::update(devices::table.filter(devices::id.eq(id)))
                    .set(update)
                    .returning(Device::as_returning())
                    .get_result::<Device>(conn)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;

        self.put(device.clone()).await;
        Ok(device)
    }

    pub async fn touch_last_seen(&self, pool: &DbPool, id: Uuid) {
        let now = Utc::now();
        if let Ok(conn) = pool.get().await {
            let result = conn
                .interact(move |conn| {
                    diesel::update(devices::table.filter(devices::id.eq(id)))
                        .set(devices::last_seen.eq(Some(now)))
                        .returning(Device::as_returning())
                        .get_result::<Device>(conn)
                })
                .await;
            if let Ok(Ok(device)) = result {
                self.put(device).await;
            }
        }
    }

    /// The limits the Device's bridge reports; none when it reports none.
    pub async fn limits(&self, id: Uuid) -> DeviceLimits {
        self.limits
            .read()
            .await
            .get(&id)
            .cloned()
            .unwrap_or_default()
    }

    pub async fn to_resource(&self, state: &Home, device: &Device) -> DeviceResource {
        let online = match state.state_cache.online_status(device.id) {
            Some(online) => online,
            None => device.last_seen.is_some_and(|ts| {
                Utc::now().signed_duration_since(ts) < chrono::Duration::hours(24)
            }),
        };
        let cached = state.state_cache.get_state(device.id);
        let mut resource = DeviceResource::from_device(device, online, cached);
        if let Some(rooms) = self.component_rooms.read().await.get(&device.id) {
            resource.component_rooms = rooms
                .iter()
                .map(|(component_id, room_id)| (component_id.clone(), room_id.to_string()))
                .collect();
        }
        resource.limits = self.limits(device.id).await;
        resource
    }
}

/// Skip deletes when z2m published an empty or truncated inventory.
fn should_apply_bridge_removals(existing_count: usize, seen_count: usize) -> bool {
    if seen_count == 0 && existing_count > 0 {
        return false;
    }
    if existing_count >= 2 && seen_count.saturating_mul(2) < existing_count {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_removals_when_bridge_list_looks_incomplete() {
        assert!(!should_apply_bridge_removals(5, 0));
        assert!(!should_apply_bridge_removals(10, 4));
        assert!(should_apply_bridge_removals(5, 3));
        assert!(should_apply_bridge_removals(1, 1));
        assert!(should_apply_bridge_removals(0, 0));
        assert!(should_apply_bridge_removals(2, 1));
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_join_that_names_no_device_type_keeps_the_known_one() {
        let home =
            crate::test_support::home(crate::test_support::test_pool(), "nemu_00000000feedbeef");
        let external_id = |n: u8| {
            format!(
                "0x{}{n:02x}",
                &uuid::Uuid::new_v4().simple().to_string()[..14]
            )
        };
        let known = external_id(1);
        let join = |external_id: String, device_type: Option<DeviceType>| {
            let home = &home;
            async move {
                home.registry
                    .upsert_from_join(
                        home,
                        Protocol::Zigbee,
                        &external_id,
                        "Desk lamp",
                        device_type,
                        None,
                    )
                    .await
                    .unwrap()
                    .device_type
            }
        };

        assert_eq!(join(known.clone(), Some(DeviceType::Light)).await, "light");
        assert_eq!(join(known, None).await, "light");
        assert_eq!(join(external_id(2), None).await, "other");
    }
}
