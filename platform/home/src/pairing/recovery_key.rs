
use diesel::PgConnection;
use serde::Serialize;

use crate::audit::{AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::identity::{read_setting, set_string};
use crate::members::require_owner;
use crate::relay_crypto::recovery_key::{OwnerRecoverySecret, RecoveryKey};
use crate::relay_crypto::wire::{b64url_decode_32, b64url_encode};
use crate::state::{DbPool, Home};

pub const OWNER_RECOVERY_SECRET_SETTING: &str = "owner_recovery_secret";

pub(crate) fn create_on(
    conn: &mut PgConnection,
    controller_id: &str,
) -> Result<RecoveryKey, String> {
    let key = RecoveryKey::generate();
    keep_on(conn, controller_id, &key)?;
    Ok(key)
}

pub(crate) fn keep_on(
    conn: &mut PgConnection,
    controller_id: &str,
    key: &RecoveryKey,
) -> Result<(), String> {
    set_string(
        conn,
        OWNER_RECOVERY_SECRET_SETTING,
        &b64url_encode(key.owner_recovery_secret().as_bytes()),
    )?;
    crate::backup_key::wrap_new_generations_to_on(conn, controller_id, key)
}

pub(crate) async fn owner_recovery_secret(
    pool: &DbPool,
) -> Result<Option<OwnerRecoverySecret>, String> {
    read_setting(pool, OWNER_RECOVERY_SECRET_SETTING)
        .await?
        .map(|kept| {
            b64url_decode_32(&kept)
                .map(OwnerRecoverySecret::from_bytes)
                .ok_or_else(|| "the kept Owner recovery secret is malformed".to_string())
        })
        .transpose()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedRecoveryKey {
    recovery_key: String,
}

pub async fn replace_recovery_key(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ReplacedRecoveryKey> {
    require_owner(state, auth).await?;
    let controller_id = state.identity.controller_id.clone();
    let audit = replacement_audit(auth);
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| Error::internal(format!("db pool error: {e}")))?;
    let key = conn
        .interact(move |conn| {
            crate::backup_key::transaction(conn, |conn| {
                let key = create_on(conn, &controller_id)?;
                crate::audit::insert_on(conn, &audit).map_err(|e| e.to_string())?;
                Ok(key)
            })
        })
        .await
        .map_err(|e| Error::internal(format!("db interact error: {e}")))?
        .map_err(Error::internal)?;
    crate::backup_key::announce(state)
        .await
        .map_err(Error::internal)?;
    Ok(ReplacedRecoveryKey {
        recovery_key: key.to_display(),
    })
}

fn replacement_audit(auth: &AuthenticatedClient) -> AuditWrite {
    AuditWrite {
        kind: AuditKind::RecoveryKeyReplacement,
        actor_user_id: auth.user_id.clone(),
        summary: format!("replaced the Recovery Key from {}", auth.label),
        detail: serde_json::json!({
            "accessClientId": auth.access_client_id,
            "accessClientLabel": auth.label,
        }),
    }
}
