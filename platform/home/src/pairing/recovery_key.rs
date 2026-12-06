//! The Controller's side of the Recovery Key (ADR-0012, ADR-0050).
//!
//! The First-Owner claim makes the Recovery Key ([`create_on`]) in the
//! claim's transaction and hands it back once, for the pair reply to carry.
//! The Controller keeps only its Owner-recovery derivation, the CPace
//! password of Recovery Key recovery. That derivation can't be turned back
//! into the Recovery Key or into its Backup-wrap derivation, so nothing the
//! Controller keeps unlocks a backup wrapped under the Recovery Key.

use diesel::PgConnection;

use crate::identity::{read_setting, set_string};
use crate::relay_crypto::recovery_key::{OwnerRecoverySecret, RecoveryKey};
use crate::relay_crypto::wire::{b64url_decode_32, b64url_encode};
use crate::state::DbPool;

/// Settings key holding the Owner-recovery derivation, base64url.
pub const OWNER_RECOVERY_SECRET_SETTING: &str = "owner_recovery_secret";

/// Makes the Home's Recovery Key and keeps its Owner-recovery derivation,
/// inside the First-Owner claim's transaction. A claim after an OS-level
/// reset replaces whatever Recovery Key the Home had before.
pub(crate) fn create_on(conn: &mut PgConnection) -> Result<RecoveryKey, String> {
    let key = RecoveryKey::generate();
    keep_on(conn, &key)?;
    Ok(key)
}

pub(crate) fn keep_on(conn: &mut PgConnection, key: &RecoveryKey) -> Result<(), String> {
    set_string(
        conn,
        OWNER_RECOVERY_SECRET_SETTING,
        &b64url_encode(key.owner_recovery_secret().as_bytes()),
    )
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
