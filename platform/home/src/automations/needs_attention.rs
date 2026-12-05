//! Automations that need attention because something they name went away.
//! Their runs are skipped until someone edits them.

use diesel::PgJsonbExpressionMethods;
use diesel::prelude::*;
use serde_json::{Value as JsonValue, json};
use uuid::Uuid;

use super::model::{NeedsAttention, RemovedDevice};
use super::store::{AutomationRow, interact};
use crate::db::schema::automations;
use crate::error::Result;
use crate::events::{AutomationChange, DeviceEvent};
use crate::state::Home;

/// The Home location was cleared: every Automation with a sun trigger or a
/// sun time point that needs nothing else needs attention. Runs in the
/// clearing transaction; returns the Automations to announce.
pub(crate) fn home_location_missing_on(conn: &mut PgConnection) -> QueryResult<Vec<Uuid>> {
    let sun = json!({ "kind": "sun" });
    let reason = serde_json::to_value(NeedsAttention::HomeLocationMissing)
        .map_err(|error| diesel::result::Error::SerializationError(Box::new(error)))?;
    diesel::update(
        automations::table
            .filter(automations::needs_attention.is_null())
            .filter(
                automations::triggers
                    .contains(json!([sun]))
                    .or(automations::conditions.contains(json!([{ "start": sun }])))
                    .or(automations::conditions.contains(json!([{ "end": sun }]))),
            ),
    )
    .set(automations::needs_attention.eq(Some(reason)))
    .returning(automations::id)
    .get_results(conn)
}

/// Pushes `automationChanged` for each Automation whose reason changed.
pub(crate) fn announce(home: &Home, changed: Vec<Uuid>) {
    for automation_id in changed {
        home.emit(DeviceEvent::AutomationChanged {
            automation_id,
            change: AutomationChange::Updated,
        });
    }
}

/// A Device became a tombstone: every Automation naming it in a trigger,
/// condition or action needs attention, keeping `device_name` visible. One
/// already missing other Devices lists this one too.
pub(crate) async fn device_removed(home: &Home, device_id: Uuid, device_name: &str) -> Result<()> {
    let removed = RemovedDevice {
        device_id,
        device_name: device_name.to_string(),
    };
    let changed = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let names = json!([{ "deviceId": device_id }]);
            let rows = automations::table
                .filter(
                    automations::triggers
                        .contains(&names)
                        .or(automations::conditions.contains(&names))
                        .or(automations::actions.contains(&names)),
                )
                .select(AutomationRow::as_select())
                .for_update()
                .load::<AutomationRow>(conn)?;
            let mut changed = Vec::new();
            for row in rows {
                let mut devices = match row
                    .needs_attention
                    .map(serde_json::from_value::<NeedsAttention>)
                {
                    Some(Ok(NeedsAttention::DeviceRemoved { devices })) => devices,
                    _ => Vec::new(),
                };
                if devices.iter().any(|device| device.device_id == device_id) {
                    continue;
                }
                devices.push(removed.clone());
                let reason = NeedsAttention::DeviceRemoved { devices };
                let reason: JsonValue = serde_json::to_value(reason)
                    .map_err(|error| diesel::result::Error::SerializationError(Box::new(error)))?;
                diesel::update(automations::table.find(row.id))
                    .set(automations::needs_attention.eq(Some(reason)))
                    .execute(conn)?;
                changed.push(row.id);
            }
            Ok(changed)
        })
    })
    .await?;
    announce(home, changed);
    Ok(())
}
