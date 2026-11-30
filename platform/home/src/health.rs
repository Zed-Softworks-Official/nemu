use serde::Serialize;

use crate::caller::AuthenticatedClient;
use crate::error::Result;
use crate::pairing::members::{MembershipRole, active_membership};
use crate::state::Home;

pub fn overall_status(db: bool, mqtt: bool) -> &'static str {
    if db && mqtt {
        "ok"
    } else if db {
        "degraded"
    } else {
        "error"
    }
}

pub async fn check_db(state: &Home) -> bool {
    let Ok(conn) = state.db.get().await else {
        return false;
    };
    conn.interact(|conn| {
        use diesel::prelude::*;
        diesel::sql_query("SELECT 1").execute(conn)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .is_some()
}

/// Which summary a caller may see (ADR-0006).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HealthView {
    /// Service and Device availability plus Controller details.
    Owner,
    /// Service and Device availability only.
    Member,
}

impl From<MembershipRole> for HealthView {
    fn from(role: MembershipRole) -> Self {
        match role {
            MembershipRole::Owner => Self::Owner,
            MembershipRole::Member => Self::Member,
        }
    }
}

/// Everything the Controller knows about its own health at one moment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HealthReadings {
    pub(crate) mqtt: bool,
    pub(crate) zigbee: bool,
    pub(crate) matter: bool,
    pub(crate) database: bool,
    pub(crate) relay_connected: bool,
    pub(crate) devices_online: usize,
    pub(crate) devices_total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSummary {
    pub(crate) view: HealthView,
    pub(crate) status: &'static str,
    pub(crate) services: ServiceAvailability,
    pub(crate) devices: DeviceAvailability,
    /// Owner view only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) controller: Option<ControllerDetails>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct ServiceAvailability {
    pub(crate) mqtt: bool,
    pub(crate) zigbee: bool,
    pub(crate) matter: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct DeviceAvailability {
    pub(crate) online: usize,
    pub(crate) total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ControllerDetails {
    pub(crate) database: bool,
    pub(crate) relay_connected: bool,
}

/// Shapes the readings for one view. A Member never sees database or Relay
/// details.
pub(crate) fn summarize(view: HealthView, readings: HealthReadings) -> HealthSummary {
    HealthSummary {
        view,
        status: overall_status(readings.database, readings.mqtt),
        services: ServiceAvailability {
            mqtt: readings.mqtt,
            zigbee: readings.zigbee,
            matter: readings.matter,
        },
        devices: DeviceAvailability {
            online: readings.devices_online,
            total: readings.devices_total,
        },
        controller: (view == HealthView::Owner).then_some(ControllerDetails {
            database: readings.database,
            relay_connected: readings.relay_connected,
        }),
    }
}

/// The Controller health summary for the caller's Membership. LAN and Relay
/// both call this, so the two transports return the same shape.
pub async fn read_health_summary(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<HealthSummary> {
    let (_, role) = active_membership(&state.db, auth).await?;
    Ok(summarize(role.into(), collect_readings(state).await))
}

async fn collect_readings(state: &Home) -> HealthReadings {
    let devices = state.registry.list().await;
    let mut devices_online = 0;
    for device in &devices {
        if state.registry.to_resource(state, device).await.online {
            devices_online += 1;
        }
    }
    HealthReadings {
        mqtt: state.health.mqtt(),
        zigbee: state.health.zigbee(),
        matter: state.health.matter(),
        database: check_db(state).await,
        relay_connected: state.health.relay(),
        devices_online,
        devices_total: devices.len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn readings() -> HealthReadings {
        HealthReadings {
            mqtt: true,
            zigbee: true,
            matter: false,
            database: true,
            relay_connected: true,
            devices_online: 3,
            devices_total: 4,
        }
    }

    #[test]
    fn each_role_gets_its_own_view() {
        assert_eq!(HealthView::from(MembershipRole::Owner), HealthView::Owner);
        assert_eq!(HealthView::from(MembershipRole::Member), HealthView::Member);
    }

    #[test]
    fn the_owner_view_includes_controller_details() {
        let body = serde_json::to_value(summarize(HealthView::Owner, readings())).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "view": "owner",
                "status": "ok",
                "services": { "mqtt": true, "zigbee": true, "matter": false },
                "devices": { "online": 3, "total": 4 },
                "controller": { "database": true, "relayConnected": true },
            })
        );
    }

    #[test]
    fn the_member_view_has_only_service_and_device_availability() {
        let body = serde_json::to_value(summarize(HealthView::Member, readings())).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "view": "member",
                "status": "ok",
                "services": { "mqtt": true, "zigbee": true, "matter": false },
                "devices": { "online": 3, "total": 4 },
            })
        );
    }

    #[test]
    fn status_degrades_without_mqtt_and_errors_without_the_database() {
        let mut down = readings();
        down.mqtt = false;
        assert_eq!(summarize(HealthView::Member, down).status, "degraded");
        down.database = false;
        assert_eq!(summarize(HealthView::Member, down).status, "error");
    }
}
