//! The Controller's side of the Recovery Key (ADR-0012, ADR-0050).
//!
//! The First-Owner claim makes the Recovery Key ([`create_on`]) in the
//! claim's transaction and hands it back once, for the pair reply to carry.
//! An Owner on a Local link can replace it ([`replace_recovery_key`]): to
//! make a Home's first one, if it was claimed before Recovery Keys existed;
//! after the claim's reply was lost; or after losing the paper copy.
//!
//! The Controller keeps two things derived from it: the Owner-recovery
//! derivation, the CPace password of Recovery Key recovery, and the public
//! half of the Backup-wrap derivation, which each Backup key generation is
//! wrapped to (`backup_key`). Neither can be turned back into the Recovery
//! Key or into the Backup-wrap derivation's private half, so nothing the
//! Controller keeps unlocks a backup wrapped to the Recovery Key.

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

/// Settings key holding the Owner-recovery derivation, base64url.
pub const OWNER_RECOVERY_SECRET_SETTING: &str = "owner_recovery_secret";

/// Makes the Home's Recovery Key and keeps what the Controller keeps of it,
/// inside the First-Owner claim's transaction. A claim after an OS-level
/// reset replaces whatever Recovery Key the Home had before.
pub(crate) fn create_on(
    conn: &mut PgConnection,
    controller_id: &str,
) -> Result<RecoveryKey, String> {
    let key = RecoveryKey::generate();
    keep_on(conn, controller_id, &key)?;
    Ok(key)
}

/// Keeps `key`'s Owner-recovery derivation as the Recovery Key check, and
/// starts a Backup key generation wrapped to its Backup-wrap derivation
/// (the first, if there is none).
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

/// What the Controller checks a Recovery Key against, if the Home has one.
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

/// A new Recovery Key, to show the Owner once.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedRecoveryKey {
    recovery_key: String,
}

/// Makes a new Recovery Key for an Owner on a Local link (the request is
/// Local-link-only). From then on only it authorizes Owner recovery and
/// unwraps the current Backup key, a new generation. Backup files made
/// before still carry the old wrap, so they open with the old Recovery Key
/// or an Owner device, and Cloud backup replaces its own under the new
/// generation.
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

/// The audit record of a replacement: who made it and from which Access
/// Client. The key itself never goes in the audit log.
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
