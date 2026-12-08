use chrono::{DateTime, Utc};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::automations::needs_attention;
use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::db::schema::home_location as location;
use crate::error::{Error, Result};
use crate::events::DeviceEvent;
use crate::members::require_owner;
use crate::pairing::members::active_membership;
use crate::state::{DbPool, Home};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Coordinates {
    pub latitude: f64,
    pub longitude: f64,
}

impl Coordinates {
    pub fn rounded(latitude: f64, longitude: f64) -> Option<Self> {
        let in_range = |value: f64, limit: f64| value.is_finite() && value.abs() <= limit;
        if !in_range(latitude, 90.0) || !in_range(longitude, 180.0) {
            return None;
        }
        Some(Self {
            latitude: round_coordinate(latitude),
            longitude: round_coordinate(longitude),
        })
    }
}

fn round_coordinate(value: f64) -> f64 {
    let rounded = (value.abs() * 100.0).round().copysign(value) / 100.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct HomeLocation {
    pub location: Option<Coordinates>,
}

pub async fn read_for_client(home: &Home, auth: &AuthenticatedClient) -> Result<HomeLocation> {
    active_membership(auth)?;
    let location = home
        .cache
        .get_or_load(&CacheKey::home_location(), || read(&home.db))
        .await?;
    Ok(HomeLocation { location })
}

pub async fn set_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    latitude: f64,
    longitude: f64,
) -> Result<HomeLocation> {
    require_owner(auth)?;
    let coordinates = Coordinates::rounded(latitude, longitude).ok_or_else(|| {
        Error::bad_request(
            "invalid_location",
            "Latitude must be between -90 and 90 and longitude between -180 and 180",
        )
    })?;
    let actor = auth.user_id();
    let changed = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let previous = load(conn)?;
            let changed = previous != Some(coordinates);
            if changed {
                diesel::insert_into(location::table)
                    .values((
                        location::singleton.eq(true),
                        location::latitude.eq(coordinates.latitude),
                        location::longitude.eq(coordinates.longitude),
                    ))
                    .on_conflict(location::singleton)
                    .do_update()
                    .set((
                        location::latitude.eq(coordinates.latitude),
                        location::longitude.eq(coordinates.longitude),
                        location::updated_at.eq(Utc::now()),
                    ))
                    .execute(conn)?;
                let what = if previous.is_some() {
                    LocationAudit::Changed
                } else {
                    LocationAudit::Set
                };
                audit::insert_on(conn, &audit_record(actor, what))?;
            }
            Ok(changed)
        })
    })
    .await?;
    announce(home, changed).await;
    Ok(HomeLocation {
        location: Some(coordinates),
    })
}

pub async fn clear_for_client(home: &Home, auth: &AuthenticatedClient) -> Result<HomeLocation> {
    require_owner(auth)?;
    let actor = auth.user_id();
    let changed = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let cleared = diesel::delete(location::table).execute(conn)? > 0;
            let mut flagged = Vec::new();
            if cleared {
                audit::insert_on(conn, &audit_record(actor, LocationAudit::Cleared))?;
                flagged = needs_attention::home_location_missing_on(conn)?;
            }
            Ok((cleared, flagged))
        })
    })
    .await?;
    let (changed, flagged) = changed;
    announce(home, changed).await;
    needs_attention::announce(home, flagged).await;
    Ok(HomeLocation { location: None })
}

async fn announce(home: &Home, changed: bool) {
    home.cache.forget(CacheKey::home_location()).await;
    if changed {
        home.emit(DeviceEvent::HomeLocationChanged);
    }
}

pub async fn read(db: &DbPool) -> Result<Option<Coordinates>> {
    interact(db, load).await
}

pub(crate) fn load(conn: &mut PgConnection) -> QueryResult<Option<Coordinates>> {
    location::table
        .select((location::latitude, location::longitude))
        .first::<(f64, f64)>(conn)
        .optional()
        .map(|row| {
            row.map(|(latitude, longitude)| Coordinates {
                latitude,
                longitude,
            })
        })
}

pub(crate) fn restore_on(
    conn: &mut PgConnection,
    restored: &ArchivedHomeLocation,
) -> QueryResult<()> {
    diesel::insert_into(location::table)
        .values((
            location::singleton.eq(true),
            location::latitude.eq(restored.latitude),
            location::longitude.eq(restored.longitude),
            location::updated_at.eq(restored.updated_at),
        ))
        .on_conflict_do_nothing()
        .execute(conn)
        .map(drop)
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub(crate) struct ArchivedHomeLocation {
    pub(crate) latitude: f64,
    pub(crate) longitude: f64,
    pub(crate) updated_at: DateTime<Utc>,
}

impl Eq for ArchivedHomeLocation {}

pub(crate) fn load_archived(conn: &mut PgConnection) -> QueryResult<Option<ArchivedHomeLocation>> {
    location::table
        .select((
            location::latitude,
            location::longitude,
            location::updated_at,
        ))
        .first::<(f64, f64, DateTime<Utc>)>(conn)
        .optional()
        .map(|row| {
            row.map(|(latitude, longitude, updated_at)| ArchivedHomeLocation {
                latitude,
                longitude,
                updated_at,
            })
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocationAudit {
    Set,
    Changed,
    Cleared,
}

fn audit_record(actor: Option<String>, what: LocationAudit) -> AuditWrite {
    let (summary, action) = match what {
        LocationAudit::Set => ("Home location set", "set"),
        LocationAudit::Changed => ("Home location changed", "changed"),
        LocationAudit::Cleared => ("Home location cleared", "cleared"),
    };
    AuditWrite {
        kind: AuditKind::HomeLocationChange,
        actor_user_id: actor,
        summary: summary.to_owned(),
        detail: json!({ "action": action }),
    }
}

async fn interact<T: Send + 'static>(
    pool: &DbPool,
    work: impl FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    let conn = pool
        .get()
        .await
        .map_err(|error| Error::internal(format!("db pool error: {error}")))?;
    conn.interact(work)
        .await
        .map_err(|error| Error::internal(format!("db interact error: {error}")))?
        .map_err(|error| Error::internal(format!("Home location query failed: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinates_are_rounded_to_two_places_half_away_from_zero() {
        let rounded = Coordinates::rounded(51.507_351, -0.127_758).unwrap();
        assert_eq!(
            rounded,
            Coordinates {
                latitude: 51.51,
                longitude: -0.13
            }
        );
        let halves = Coordinates::rounded(-33.125, 151.375).unwrap();
        assert_eq!(
            halves,
            Coordinates {
                latitude: -33.13,
                longitude: 151.38
            }
        );
        let tiny = Coordinates::rounded(-0.001, 0.004).unwrap();
        assert_eq!(
            serde_json::to_value(tiny).unwrap(),
            json!({ "latitude": 0.0, "longitude": 0.0 })
        );
    }

    #[test]
    fn out_of_range_or_not_finite_coordinates_are_refused() {
        assert!(Coordinates::rounded(90.0, 180.0).is_some());
        assert!(Coordinates::rounded(-90.0, -180.0).is_some());
        assert!(Coordinates::rounded(90.01, 0.0).is_none());
        assert!(Coordinates::rounded(0.0, -180.5).is_none());
        assert!(Coordinates::rounded(f64::NAN, 0.0).is_none());
        assert!(Coordinates::rounded(0.0, f64::INFINITY).is_none());
    }
}
