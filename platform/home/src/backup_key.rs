//! The Home's Backup key (ADR-0050): an X25519 key pair with a generation
//! number. Every Home backup is encrypted to the newest generation's public
//! half ([`current_public_key`], the Archiver's backup input). Core keeps
//! every generation's private half; Owner Access Clients fetch the current
//! one on a Local link ([`get_backup_key`]); and each generation is wrapped
//! to the Recovery Key's Backup-wrap derivation, whose public half is all
//! the Controller keeps of it (`relay_crypto::recovery_key`).
//!
//! Core makes generation 1 when the Home is claimed, or on first start for
//! a Home claimed before there were Backup keys ([`ensure`]). It makes the
//! next one ([`rotate_on`]) in the same transaction that ends an Owner
//! Membership, demotes an Owner or revokes an Owner Access Client, so
//! whoever lost access never holds the generation new backups use.
//! [`BackupKeyGenerations`] tells Cloud backup about a new generation.
//!
//! A restore needs the generation the backup was made with
//! ([`restore_key`]): Core's own when the backup is this Controller's and
//! it still holds that generation, otherwise one an Owner's Access Client
//! passes, or the Recovery Key.

use diesel::PgConnection;
use diesel::prelude::*;
use rand::Rng;
use serde::Serialize;
use tokio::sync::watch;

use crate::caller::AuthenticatedClient;
use crate::db::schema::backup_keys;
use crate::error::{Error, Result};
use crate::identity::{get_string, set_string};
use crate::members::require_owner;
use crate::relay_crypto::hpke;
use crate::relay_crypto::recovery_key::{RecoveryKey, wrap_to_recovery_key};
use crate::relay_crypto::wire::{b64url_decode_32, b64url_encode, lv_cat};
use crate::state::{DbPool, Home};

/// Settings key holding the public half of the Recovery Key's Backup-wrap
/// derivation, base64url: what each new generation is wrapped to.
pub const RECOVERY_WRAP_PUBLIC_KEY_SETTING: &str = "recovery_wrap_public_key";

const WRAP_CONTEXT_LABEL: &[u8] = b"nemu-backup-key-v1";

/// A Backup key generation's public half: what a backup is encrypted to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackupPublicKey {
    pub generation: u32,
    pub key: [u8; 32],
}

/// A Backup key generation's private half: what opens a backup made with
/// that generation. Debug output does not reveal it, and it is zeroed on
/// drop.
#[derive(Clone)]
pub struct BackupPrivateKey {
    pub generation: u32,
    secret: [u8; 32],
}

impl BackupPrivateKey {
    pub fn new(generation: u32, secret: [u8; 32]) -> Self {
        Self { generation, secret }
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.secret
    }

    pub fn public_key(&self) -> BackupPublicKey {
        BackupPublicKey {
            generation: self.generation,
            key: hpke::public_key(&self.secret),
        }
    }
}

impl std::fmt::Debug for BackupPrivateKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "BackupPrivateKey(generation {}, redacted)",
            self.generation
        )
    }
}

impl Drop for BackupPrivateKey {
    fn drop(&mut self) {
        self.secret.fill(0);
    }
}

/// What a wrap of `generation` is bound to.
pub fn wrap_context(controller_id: &str, generation: u32) -> Vec<u8> {
    lv_cat(&[
        WRAP_CONTEXT_LABEL,
        controller_id.as_bytes(),
        &generation.to_be_bytes(),
    ])
}

/// The newest generation Core has told anyone about. Cloud backup (NEM-462)
/// subscribes, takes a backup with a new generation and then deletes the
/// Cloud backups under older ones.
pub struct BackupKeyGenerations(watch::Sender<Option<u32>>);

impl Default for BackupKeyGenerations {
    fn default() -> Self {
        Self(watch::channel(None).0)
    }
}

impl BackupKeyGenerations {
    pub fn subscribe(&self) -> watch::Receiver<Option<u32>> {
        self.0.subscribe()
    }

    fn announce(&self, generation: Option<u32>) {
        self.0.send_if_modified(|current| {
            let changed = *current != generation;
            *current = generation;
            changed
        });
    }
}

#[derive(Queryable)]
struct Row {
    generation: i32,
    public_key: Vec<u8>,
    private_key: Vec<u8>,
    recovery_wrap: Option<Vec<u8>>,
}

impl Row {
    fn generation(&self) -> u32 {
        u32::try_from(self.generation).unwrap_or(0)
    }

    fn private_key(&self) -> Option<BackupPrivateKey> {
        let secret: [u8; 32] = self.private_key.as_slice().try_into().ok()?;
        Some(BackupPrivateKey::new(self.generation(), secret))
    }
}

fn select_row() -> diesel::dsl::Select<
    backup_keys::table,
    (
        backup_keys::generation,
        backup_keys::public_key,
        backup_keys::private_key,
        backup_keys::recovery_wrap,
    ),
> {
    backup_keys::table.select((
        backup_keys::generation,
        backup_keys::public_key,
        backup_keys::private_key,
        backup_keys::recovery_wrap,
    ))
}

fn current_on(conn: &mut PgConnection) -> QueryResult<Option<Row>> {
    select_row()
        .order(backup_keys::generation.desc())
        .first(conn)
        .optional()
}

fn recovery_wrap_public_key_on(conn: &mut PgConnection) -> Result<Option<[u8; 32]>, String> {
    get_string(conn, RECOVERY_WRAP_PUBLIC_KEY_SETTING)?
        .map(|kept| {
            b64url_decode_32(&kept)
                .ok_or_else(|| "the kept Recovery Key wrap key is malformed".to_string())
        })
        .transpose()
}

fn wrap_on(
    conn: &mut PgConnection,
    controller_id: &str,
    key: &BackupPrivateKey,
) -> Result<Option<Vec<u8>>, String> {
    recovery_wrap_public_key_on(conn)?
        .map(|public| {
            wrap_to_recovery_key(
                &public,
                &wrap_context(controller_id, key.generation),
                key.as_bytes(),
            )
            .map_err(|error| format!("wrapping the Backup key failed: {error}"))
        })
        .transpose()
}

/// Makes the next generation, wrapped to the Recovery Key if the Home has
/// one. Concurrent callers queue on the table lock, so each makes its own.
fn create_next_on(conn: &mut PgConnection, controller_id: &str) -> Result<u32, String> {
    diesel::sql_query("LOCK TABLE backup_keys IN SHARE ROW EXCLUSIVE MODE")
        .execute(conn)
        .map_err(|e| format!("locking Backup keys failed: {e}"))?;
    let generation = current_on(conn)
        .map_err(|e| format!("reading the Backup key failed: {e}"))?
        .map_or(1, |row| row.generation() + 1);
    let mut secret = [0u8; 32];
    rand::rng().fill_bytes(&mut secret);
    let key = BackupPrivateKey::new(generation, secret);
    secret.fill(0);
    let recovery_wrap = wrap_on(conn, controller_id, &key)?;
    diesel::insert_into(backup_keys::table)
        .values((
            backup_keys::generation.eq(i32::try_from(generation).map_err(|e| e.to_string())?),
            backup_keys::public_key.eq(key.public_key().key.to_vec()),
            backup_keys::private_key.eq(key.as_bytes().to_vec()),
            backup_keys::recovery_wrap.eq(recovery_wrap),
        ))
        .execute(conn)
        .map_err(|e| format!("keeping the Backup key failed: {e}"))?;
    Ok(generation)
}

/// Makes generation 1 if the Home has no Backup key yet.
pub(crate) fn ensure_on(conn: &mut PgConnection, controller_id: &str) -> Result<(), String> {
    let exists = current_on(conn)
        .map_err(|e| format!("reading the Backup key failed: {e}"))?
        .is_some();
    if !exists {
        create_next_on(conn, controller_id)?;
    }
    Ok(())
}

/// Makes the next generation. Called in the transaction that takes an
/// Owner's access away, so it commits only with that change.
pub(crate) fn rotate_on(conn: &mut PgConnection, controller_id: &str) -> Result<u32, String> {
    create_next_on(conn, controller_id)
}

/// Keeps `key` as what new generations are wrapped to, and wraps the
/// current generation to it, inside the transaction that replaces the
/// Recovery Key. Older generations keep their wraps: backups made with them
/// already carry those.
pub(crate) fn rewrap_on(
    conn: &mut PgConnection,
    controller_id: &str,
    key: &RecoveryKey,
) -> Result<(), String> {
    set_string(
        conn,
        RECOVERY_WRAP_PUBLIC_KEY_SETTING,
        &b64url_encode(&key.backup_wrap_key().public_key()),
    )?;
    ensure_on(conn, controller_id)?;
    let current = current_on(conn)
        .map_err(|e| format!("reading the Backup key failed: {e}"))?
        .and_then(|row| row.private_key())
        .ok_or_else(|| "the Home has no readable Backup key".to_string())?;
    let wrap = wrap_on(conn, controller_id, &current)?;
    diesel::update(
        backup_keys::table.find(i32::try_from(current.generation).map_err(|e| e.to_string())?),
    )
    .set(backup_keys::recovery_wrap.eq(wrap))
    .execute(conn)
    .map_err(|e| format!("rewrapping the Backup key failed: {e}"))?;
    Ok(())
}

/// A transaction whose steps report errors as text.
pub(crate) fn transaction<T>(
    conn: &mut PgConnection,
    run: impl FnOnce(&mut PgConnection) -> Result<T, String>,
) -> Result<T, String> {
    struct Failed(String);
    impl From<diesel::result::Error> for Failed {
        fn from(error: diesel::result::Error) -> Self {
            Self(error.to_string())
        }
    }
    conn.transaction(|conn| run(conn).map_err(Failed))
        .map_err(|Failed(error)| error)
}

async fn with_conn<T: Send + 'static>(
    pool: &DbPool,
    run: impl FnOnce(&mut PgConnection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    crate::db_conn::interact(pool, run).await?
}

/// Makes the Home's first Backup key if it is claimed and has none: for a
/// Home claimed before Backup keys existed. Core runs it at start.
pub async fn ensure(state: &Home) -> Result<(), String> {
    let controller_id = state.identity.controller_id.clone();
    with_conn(&state.db, move |conn| {
        transaction(conn, |conn| {
            let claimed = crate::pairing::claim::member_count(conn)
                .map_err(|e| format!("counting Members failed: {e}"))?
                > 0;
            if claimed {
                ensure_on(conn, &controller_id)?;
            }
            Ok(())
        })
    })
    .await?;
    announce(state).await
}

/// Tells [`BackupKeyGenerations`] subscribers the current generation.
/// Callers run it after a change that may have rotated the key commits.
pub(crate) async fn announce(state: &Home) -> Result<(), String> {
    let generation = with_conn(&state.db, |conn| {
        current_on(conn)
            .map(|row| row.map(|row| row.generation()))
            .map_err(|e| format!("reading the Backup key failed: {e}"))
    })
    .await?;
    state.backup_keys.announce(generation);
    Ok(())
}

/// The current generation's public half: what the next backup is
/// encrypted to. `None` before the Home is claimed.
pub async fn current_public_key(pool: &DbPool) -> Result<Option<BackupPublicKey>, String> {
    with_conn(pool, |conn| {
        current_on(conn)
            .map_err(|e| format!("reading the Backup key failed: {e}"))
            .map(|row| {
                row.and_then(|row| row.private_key())
                    .map(|key| key.public_key())
            })
    })
    .await
}

/// The current Backup key as an Owner Access Client keeps it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupKeyResource {
    generation: u32,
    public_key: String,
    private_key: String,
}

/// The current Backup key, for an Owner's Access Client to keep. The
/// request is Local-link-only, so the key never travels through Convex.
pub async fn get_backup_key(state: &Home, auth: &AuthenticatedClient) -> Result<BackupKeyResource> {
    require_owner(state, auth).await?;
    let controller_id = state.identity.controller_id.clone();
    let key = with_conn(&state.db, move |conn| {
        transaction(conn, |conn| {
            ensure_on(conn, &controller_id)?;
            current_on(conn)
                .map_err(|e| format!("reading the Backup key failed: {e}"))?
                .and_then(|row| row.private_key())
                .ok_or_else(|| "the Home has no readable Backup key".to_string())
        })
    })
    .await
    .map_err(Error::internal)?;
    Ok(BackupKeyResource {
        generation: key.generation,
        public_key: b64url_encode(&key.public_key().key),
        private_key: b64url_encode(key.as_bytes()),
    })
}

/// What a backup's header records about the Backup key it was made with
/// (the Archiver writes it, NEM-460): enough to pick or unwrap the key
/// without decrypting anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupKeyHeader {
    pub controller_id: String,
    /// The Controller's Ed25519 identity public key, which signs the
    /// archive and derives `controller_id` (ADR-0041).
    pub identity_key: [u8; 32],
    pub generation: u32,
    pub public_key: [u8; 32],
    /// The generation's private key wrapped to the Recovery Key, if the
    /// Home had one when the backup was made.
    pub recovery_wrap: Option<Vec<u8>>,
}

/// The header for a backup made now, with the current generation. `None`
/// before the Home is claimed.
pub async fn header_for_new_backup(state: &Home) -> Result<Option<BackupKeyHeader>, String> {
    let controller_id = state.identity.controller_id.clone();
    let identity_key = state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes();
    with_conn(&state.db, move |conn| {
        let row = current_on(conn).map_err(|e| format!("reading the Backup key failed: {e}"))?;
        Ok(row.and_then(|row| {
            Some(BackupKeyHeader {
                controller_id,
                identity_key,
                generation: row.generation(),
                public_key: row.public_key.as_slice().try_into().ok()?,
                recovery_wrap: row.recovery_wrap,
            })
        }))
    })
    .await
}

/// A Backup key a restore request carries, for a backup Core can't open
/// with its own.
pub enum SuppliedBackupKey {
    /// From an Owner's Access Client, over a Local link.
    FromAccessClient([u8; 32]),
    /// The Recovery Key as the Owner typed it, which unwraps the header's
    /// `recovery_wrap`.
    RecoveryKey(String),
}

impl std::fmt::Debug for SuppliedBackupKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FromAccessClient(_) => f.write_str("FromAccessClient(redacted)"),
            Self::RecoveryKey(_) => f.write_str("RecoveryKey(redacted)"),
        }
    }
}

fn held_on(conn: &mut PgConnection, generation: u32) -> Result<Option<BackupPrivateKey>, String> {
    let Ok(generation) = i32::try_from(generation) else {
        return Ok(None);
    };
    select_row()
        .filter(backup_keys::generation.eq(generation))
        .first::<Row>(conn)
        .optional()
        .map(|row| row.and_then(|row| row.private_key()))
        .map_err(|e| format!("reading the Backup key failed: {e}"))
}

/// The restore-key rule (ADR-0050): the private key that opens a backup
/// with `header`. Core uses its own when the backup is this Controller's
/// and it still holds that generation. Otherwise `supplied` must be the key
/// from an Owner's Access Client, or the Recovery Key that unwraps the
/// header's wrap. Either must match the header's public key.
pub async fn restore_key(
    state: &Home,
    header: &BackupKeyHeader,
    supplied: Option<SuppliedBackupKey>,
) -> Result<BackupPrivateKey> {
    if header.controller_id == state.identity.controller_id {
        let generation = header.generation;
        let held = with_conn(&state.db, move |conn| held_on(conn, generation))
            .await
            .map_err(Error::internal)?;
        if let Some(held) = held.filter(|held| held.public_key().key == header.public_key) {
            return Ok(held);
        }
    }
    let wrong_key = || {
        Error::bad_request(
            "wrong_backup_key",
            "That Backup key doesn't open this backup.",
        )
    };
    let key = match supplied {
        None => {
            return Err(Error::bad_request(
                "backup_key_required",
                "This Controller doesn't hold the key for this backup. Restore it from an Owner's device, or with the Recovery Key.",
            ));
        }
        Some(SuppliedBackupKey::FromAccessClient(secret)) => {
            BackupPrivateKey::new(header.generation, secret)
        }
        Some(SuppliedBackupKey::RecoveryKey(typed)) => {
            let recovery_key = RecoveryKey::parse(&typed).map_err(|_| {
                Error::bad_request("invalid_recovery_key", "That isn't a Recovery Key.")
            })?;
            let wrong_recovery_key = || {
                Error::bad_request(
                    "wrong_recovery_key",
                    "That Recovery Key doesn't open this backup. It may open backups made before the Recovery Key was replaced.",
                )
            };
            let wrap = header
                .recovery_wrap
                .as_deref()
                .ok_or_else(wrong_recovery_key)?;
            let secret: [u8; 32] = recovery_key
                .backup_wrap_key()
                .unwrap(
                    &wrap_context(&header.controller_id, header.generation),
                    wrap,
                )
                .ok()
                .and_then(|secret| secret.as_slice().try_into().ok())
                .ok_or_else(wrong_recovery_key)?;
            BackupPrivateKey::new(header.generation, secret)
        }
    };
    if key.public_key().key != header.public_key {
        return Err(wrong_key());
    }
    Ok(key)
}
