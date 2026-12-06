use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tracing::{info, warn};

use crate::crypto::derive_controller_id;
use crate::crypto::{ControllerEncryptionKey, ControllerKeypair};
use crate::db::models::{NewSetting, Setting};
use crate::db::schema::settings;
use crate::state::DbPool;

const KEY_CONTROLLER_ID: &str = "controller_id";
const KEY_CONTROLLER_NAME: &str = "controller_name";
const KEY_PRIVATE_KEY: &str = "private_key";
const KEY_PUBLIC_KEY: &str = "public_key";
const KEY_ENCRYPTION_PRIVATE_KEY: &str = "encryption_private_key";
const KEY_ENCRYPTION_PUBLIC_KEY: &str = "encryption_public_key";

#[derive(Debug, Clone)]
pub struct ControllerIdentity {
    pub controller_id: String,
    pub name: String,
    /// Ed25519 identity key.
    pub keypair: ControllerKeypair,
    /// X25519 key, created and stored the same way.
    pub encryption_key: ControllerEncryptionKey,
    /// The identity epoch this Controller instance started at, which it
    /// states to Convex. Only a restore raises the epoch, and the restored
    /// Core does so before it loads its identity
    /// (`home_backups::keep_after_restore`).
    pub identity_epoch: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct StringValue {
    value: String,
}

pub async fn load_or_create_identity(
    pool: &DbPool,
    default_name: &str,
) -> Result<ControllerIdentity, String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;

    let default_name = default_name.to_string();
    conn.interact(move |conn| load_or_create_identity_sync(conn, &default_name))
        .await
        .map_err(|e| format!("db interact error: {e}"))?
}

fn load_or_create_identity_sync(
    conn: &mut PgConnection,
    default_name: &str,
) -> Result<ControllerIdentity, String> {
    let name = match get_string(conn, KEY_CONTROLLER_NAME)? {
        Some(name) => name,
        None => {
            set_string(conn, KEY_CONTROLLER_NAME, default_name)?;
            default_name.to_string()
        }
    };

    let keypair = match get_string(conn, KEY_PRIVATE_KEY)? {
        Some(private_key_b64) => ControllerKeypair::from_private_key_b64(&private_key_b64)?,
        None => {
            let keypair = ControllerKeypair::generate();
            set_string(conn, KEY_PRIVATE_KEY, &keypair.private_key_b64)?;
            set_string(conn, KEY_PUBLIC_KEY, &keypair.public_key_b64)?;
            info!("generated new controller keypair");
            keypair
        }
    };

    let controller_id = derive_controller_id(&keypair.signing_key.verifying_key().to_bytes());
    match get_string(conn, KEY_CONTROLLER_ID)? {
        Some(stored) if stored == controller_id => {}
        stored => {
            set_string(conn, KEY_CONTROLLER_ID, &controller_id)?;
            if let Some(previous) = stored {
                info!(
                    previous = %previous,
                    controller_id = %controller_id,
                    "replaced the Controller ID with the one derived from the identity key"
                );
            }
        }
    }

    let encryption_key = match get_string(conn, KEY_ENCRYPTION_PRIVATE_KEY)? {
        Some(private_key_b64) => ControllerEncryptionKey::from_private_key_b64(&private_key_b64)?,
        None => {
            let key = ControllerEncryptionKey::generate();
            set_string(conn, KEY_ENCRYPTION_PRIVATE_KEY, &key.private_key_b64())?;
            set_string(conn, KEY_ENCRYPTION_PUBLIC_KEY, &key.public_key_b64())?;
            info!(controller_id = %controller_id, "generated new controller encryption key");
            key
        }
    };

    Ok(ControllerIdentity {
        controller_id,
        name,
        keypair,
        encryption_key,
        identity_epoch: identity_epoch_on(conn)?,
    })
}

#[allow(dead_code)]
pub(crate) async fn update_controller_name(pool: &DbPool, name: &str) -> Result<(), String> {
    let conn = pool
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    let name = name.to_string();
    conn.interact(move |conn| set_string(conn, KEY_CONTROLLER_NAME, &name))
        .await
        .map_err(|e| format!("db interact error: {e}"))?
}

pub fn get_string(conn: &mut PgConnection, key: &str) -> Result<Option<String>, String> {
    let row: Option<Setting> = settings::table
        .find(key)
        .first(conn)
        .optional()
        .map_err(|e| format!("settings read failed: {e}"))?;

    match row {
        Some(setting) => {
            if let Ok(parsed) = serde_json::from_value::<StringValue>(setting.value.clone()) {
                return Ok(Some(parsed.value));
            }
            if let Some(s) = setting.value.as_str() {
                return Ok(Some(s.to_string()));
            }
            warn!(key, "settings value is not a string");
            Ok(None)
        }
        None => Ok(None),
    }
}

pub async fn read_setting(pool: &DbPool, key: &str) -> Result<Option<String>, String> {
    let key = key.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|error| format!("db pool error: {error}"))?;
    conn.interact(move |conn| get_string(conn, &key))
        .await
        .map_err(|error| format!("db interact error: {error}"))?
}

pub async fn write_setting(pool: &DbPool, key: &str, value: &str) -> Result<(), String> {
    let key = key.to_string();
    let value = value.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|error| format!("db pool error: {error}"))?;
    conn.interact(move |conn| set_string(conn, &key, &value))
        .await
        .map_err(|error| format!("db interact error: {error}"))?
}

/// Deletes `key` while it still holds `value`, so a newer value written
/// meanwhile stays.
pub async fn clear_setting_if(pool: &DbPool, key: &str, value: &str) -> Result<(), String> {
    let key = key.to_string();
    let value = value.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|error| format!("db pool error: {error}"))?;
    conn.interact(move |conn| {
        diesel::delete(
            settings::table
                .find(&key)
                .filter(settings::value.eq(json!({ "value": value }))),
        )
        .execute(conn)
        .map(|_| ())
        .map_err(|e| format!("settings delete failed: {e}"))
    })
    .await
    .map_err(|error| format!("db interact error: {error}"))?
}

pub fn set_string(conn: &mut PgConnection, key: &str, value: &str) -> Result<(), String> {
    let payload = json!({ "value": value });
    diesel::insert_into(settings::table)
        .values(NewSetting {
            key,
            value: payload.clone(),
        })
        .on_conflict(settings::key)
        .do_update()
        .set(settings::value.eq(payload))
        .execute(conn)
        .map_err(|e| format!("settings write failed: {e}"))?;
    Ok(())
}

/// The identity epoch of a Home that has never been restored onto a new
/// Controller instance.
pub const INITIAL_IDENTITY_EPOCH: u64 = 1;

/// The settings key a Home restore raises (`home_backups::keep_after_restore`).
/// Changing it republishes every Membership routing projection
/// (`pairing::routing`).
pub const IDENTITY_EPOCH_SETTING: &str = "identity_epoch";

/// The Controller's current identity epoch, on `conn`.
pub fn identity_epoch_on(conn: &mut PgConnection) -> Result<u64, String> {
    Ok(get_string(conn, IDENTITY_EPOCH_SETTING)?
        .and_then(|value| value.parse().ok())
        .unwrap_or(INITIAL_IDENTITY_EPOCH))
}

/// The Controller's current identity epoch. Access Clients learn it from
/// the signed Membership routing projection, with the signed
/// `retired_epoch` reply as a backstop.
pub async fn current_identity_epoch(state: &crate::Home) -> Result<u64, String> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| format!("db pool error: {e}"))?;
    conn.interact(identity_epoch_on)
        .await
        .map_err(|e| format!("db interact error: {e}"))?
}

/// The settings key holding the Controller ID Convex last accepted a
/// registration for. The Controller is registered while it equals the
/// current Controller ID, so re-deriving the ID (ADR-0041) unregisters it.
pub const REGISTERED_CONTROLLER_ID_SETTING: &str = "registered_controller_id";

/// Whether Convex has accepted a registration for this Controller ID.
pub async fn is_registered(pool: &DbPool, controller_id: &str) -> Result<bool, String> {
    let controller_id = controller_id.to_string();
    let conn = pool
        .get()
        .await
        .map_err(|error| format!("db pool error: {error}"))?;
    conn.interact(move |conn| registered_on(conn, &controller_id))
        .await
        .map_err(|error| format!("db interact error: {error}"))?
}

pub fn registered_on(conn: &mut PgConnection, controller_id: &str) -> Result<bool, String> {
    Ok(get_string(conn, REGISTERED_CONTROLLER_ID_SETTING)?.as_deref() == Some(controller_id))
}

/// The Controller ID the server last derived and stored, for host commands
/// that run without loading the identity key.
pub async fn stored_controller_id(pool: &DbPool) -> Result<Option<String>, String> {
    read_setting(pool, KEY_CONTROLLER_ID).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_controller_creates_and_keeps_its_encryption_key_beside_its_identity_key() {
        let _home = crate::db::HOME_TABLES.lock().await;
        let pool = crate::db::test_pool();
        let first = load_or_create_identity(&pool, "Home").await.unwrap();
        let again = load_or_create_identity(&pool, "Home").await.unwrap();
        assert_eq!(
            first.encryption_key.public_key,
            again.encryption_key.public_key
        );
        assert_eq!(first.keypair.public_key_b64, again.keypair.public_key_b64);
        assert_eq!(
            crate::relay_crypto::hpke::public_key(&again.encryption_key.secret_key),
            again.encryption_key.public_key
        );
        assert_eq!(
            read_setting(&pool, KEY_ENCRYPTION_PUBLIC_KEY)
                .await
                .unwrap(),
            Some(first.encryption_key.public_key_b64())
        );
        assert_ne!(
            first.encryption_key.public_key,
            first.keypair.signing_key.verifying_key().to_bytes()
        );
    }

    /// What Core kept for its LAN TLS until NEM-337 retired it.
    const LAN_TLS_SETTINGS: [&str; 8] = [
        "tls_cert_pem",
        "tls_key_pem",
        "tls_san",
        "tls_le_cert_pem",
        "tls_le_key_pem",
        "tls_le_pending_key_pem",
        "tls_le_pending_hostname",
        "tls_lan_hostname",
    ];

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn the_lan_tls_migration_deletes_every_lan_tls_setting_and_nothing_else() {
        use diesel::connection::SimpleConnection;
        let _home = crate::db::HOME_TABLES.lock().await;
        let pool = crate::db::test_pool();
        let identity = load_or_create_identity(&pool, "Home").await.unwrap();
        for key in LAN_TLS_SETTINGS {
            write_setting(&pool, key, "kept until NEM-337")
                .await
                .unwrap();
        }

        let conn = pool.get().await.unwrap();
        conn.interact(|conn| {
            conn.batch_execute(include_str!(
                "../../db/migrations/2026-12-01-000001-0000_drop_lan_tls_settings/up.sql"
            ))
        })
        .await
        .unwrap()
        .unwrap();

        for key in LAN_TLS_SETTINGS {
            assert_eq!(read_setting(&pool, key).await.unwrap(), None, "{key}");
        }
        assert_eq!(
            read_setting(&pool, KEY_CONTROLLER_ID).await.unwrap(),
            Some(identity.controller_id)
        );
        assert_eq!(
            read_setting(&pool, KEY_PRIVATE_KEY).await.unwrap(),
            Some(identity.keypair.private_key_b64)
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn an_old_random_controller_id_is_replaced_by_the_one_derived_from_the_kept_key() {
        use base64::Engine;
        let _home = crate::db::HOME_TABLES.lock().await;
        let pool = crate::db::test_pool();
        let kept = load_or_create_identity(&pool, "Home").await.unwrap();
        // The `controller` signing key of the shared relay-crypto vectors.
        let vector_key = base64::engine::general_purpose::STANDARD.encode(
            hex::decode("3acff3161e1e1581410cf9fb3ec8f0cf75488c5e4df1b5a9d36fe6ed98b5d88d")
                .unwrap(),
        );
        write_setting(&pool, KEY_PRIVATE_KEY, &vector_key)
            .await
            .unwrap();
        let old_random_id = "nemu_0123456789abcdef";
        write_setting(&pool, KEY_CONTROLLER_ID, old_random_id)
            .await
            .unwrap();

        let after = load_or_create_identity(&pool, "Home").await.unwrap();

        assert_eq!(after.controller_id, "nemu_25d5ba67a8c15121c405e90e7fdffe80");
        assert_eq!(
            hex::encode(after.keypair.signing_key.to_bytes()),
            "3acff3161e1e1581410cf9fb3ec8f0cf75488c5e4df1b5a9d36fe6ed98b5d88d"
        );
        assert_eq!(
            read_setting(&pool, KEY_CONTROLLER_ID).await.unwrap(),
            Some(after.controller_id)
        );

        write_setting(&pool, KEY_PRIVATE_KEY, &kept.keypair.private_key_b64)
            .await
            .unwrap();
        load_or_create_identity(&pool, "Home").await.unwrap();
    }
}
