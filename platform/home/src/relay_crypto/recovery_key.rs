//! The Recovery Key (ADR-0012, ADR-0050): 160 random bits the Controller
//! makes at the First-Owner claim and shows the Owner once, written as 32
//! Crockford base32 characters in groups of four.
//!
//! Two keys come from it, by HKDF-SHA256 with the key bytes as input and
//! separate `info` labels, so neither says anything about the other:
//!
//! - [`RecoveryKey::owner_recovery_secret`] (`"nemu-recovery-key-owner-recovery-v1"`):
//!   the CPace password of Recovery Key Owner authorization. The Controller
//!   keeps this, and only this, to check the Recovery Key.
//! - [`RecoveryKey::backup_wrap_key`] (`"nemu-recovery-key-backup-wrap-v1"`):
//!   the seed of the X25519 key pair the Home's Backup key is wrapped to
//!   (HPKE base mode). The Controller keeps only its public half, so it can
//!   wrap each new Backup key generation; it derives the private half only
//!   from a Recovery Key an Owner types.
//!
//! The Recovery Key reaches the first Owner in the pair reply of the claim,
//! encrypted under a key exported from that pair request's HPKE context
//! ([`seal_for_first_owner`]), because a Local link's handshakes aren't
//! sealed. The TypeScript twin is `@nemu/protocol/relay-crypto`'s
//! `recovery-key.ts`; both are checked against the shared wire vectors.

use hkdf::Hkdf;
use rand::Rng;
use sha2::Sha256;
use subtle::ConstantTimeEq;

use super::hpke::{self, HpkeError, KEY_LEN, NONCE_LEN};
use super::wire::lv_cat;

/// The Recovery Key's length in bytes.
pub const RECOVERY_KEY_LEN: usize = 20;
/// Characters a Recovery Key is written with.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHARS: usize = RECOVERY_KEY_LEN * 8 / 5;
const GROUP: usize = 4;

const SALT: &[u8] = b"nemu-recovery-key-v1";
pub(crate) const OWNER_RECOVERY_INFO: &[u8] = b"nemu-recovery-key-owner-recovery-v1";
pub(crate) const BACKUP_WRAP_INFO: &[u8] = b"nemu-recovery-key-backup-wrap-v1";
/// HPKE exporter context for the key that carries the Recovery Key in the
/// First-Owner claim's pair reply.
pub const FIRST_OWNER_EXPORT: &[u8] = b"nemu-first-owner-recovery-key-v1";
const FIRST_OWNER_LABEL: &[u8] = b"nemu-first-owner-recovery-key-payload-v1";
const BACKUP_WRAP_LABEL: &[u8] = b"nemu-backup-key-wrap-v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid_recovery_key")]
pub struct InvalidRecoveryKey;

/// The Recovery Key. Debug output does not reveal it, and it is zeroed on drop.
pub struct RecoveryKey([u8; RECOVERY_KEY_LEN]);

impl std::fmt::Debug for RecoveryKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RecoveryKey(redacted)")
    }
}

impl Drop for RecoveryKey {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

impl RecoveryKey {
    pub fn generate() -> Self {
        let mut bytes = [0u8; RECOVERY_KEY_LEN];
        rand::rng().fill_bytes(&mut bytes);
        Self(bytes)
    }

    pub fn from_bytes(bytes: [u8; RECOVERY_KEY_LEN]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; RECOVERY_KEY_LEN] {
        &self.0
    }

    /// Reads a Recovery Key as an Owner types it: any case, with or without
    /// hyphens and spaces, and `O`, `I` and `L` read as `0`, `1` and `1`.
    pub fn parse(text: &str) -> Result<Self, InvalidRecoveryKey> {
        let mut bits: u64 = 0;
        let mut held = 0u32;
        let mut out = [0u8; RECOVERY_KEY_LEN];
        let mut written = 0usize;
        let mut read = 0usize;
        for c in text.chars() {
            if c == '-' || c.is_whitespace() {
                continue;
            }
            let value = match c.to_ascii_uppercase() {
                'O' => 0,
                'I' | 'L' => 1,
                upper => ALPHABET
                    .iter()
                    .position(|&a| a as char == upper)
                    .ok_or(InvalidRecoveryKey)? as u64,
            };
            read += 1;
            if read > CHARS {
                return Err(InvalidRecoveryKey);
            }
            bits = (bits << 5) | value;
            held += 5;
            if held >= 8 {
                held -= 8;
                out[written] = (bits >> held) as u8;
                written += 1;
                bits &= (1 << held) - 1;
            }
        }
        if read != CHARS {
            return Err(InvalidRecoveryKey);
        }
        Ok(Self(out))
    }

    /// The Recovery Key as the Owner writes it down:
    /// `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`.
    pub fn to_display(&self) -> String {
        let mut chars = Vec::with_capacity(CHARS);
        let mut bits: u64 = 0;
        let mut held = 0u32;
        for byte in self.0 {
            bits = (bits << 8) | u64::from(byte);
            held += 8;
            while held >= 5 {
                held -= 5;
                chars.push(ALPHABET[((bits >> held) & 31) as usize] as char);
            }
            bits &= (1 << held) - 1;
        }
        chars
            .chunks(GROUP)
            .map(|group| group.iter().collect::<String>())
            .collect::<Vec<_>>()
            .join("-")
    }

    fn derive(&self, info: &[u8]) -> [u8; 32] {
        let mut out = [0u8; 32];
        Hkdf::<Sha256>::new(Some(SALT), &self.0)
            .expand(info, &mut out)
            .expect("32 bytes is a valid HKDF-SHA256 length");
        out
    }

    /// What the Controller keeps to check the Recovery Key, and the CPace
    /// password both sides of a recovery run use.
    pub fn owner_recovery_secret(&self) -> OwnerRecoverySecret {
        OwnerRecoverySecret(self.derive(OWNER_RECOVERY_INFO))
    }

    /// The derivation the Home's Backup key is wrapped to.
    pub fn backup_wrap_key(&self) -> BackupWrapKey {
        BackupWrapKey(self.derive(BACKUP_WRAP_INFO))
    }
}

/// The Owner-recovery derivation of a Recovery Key. It authorizes Owner
/// recovery runs only; nothing derives the Backup wrap key from it.
#[derive(Clone, PartialEq, Eq)]
pub struct OwnerRecoverySecret(pub(crate) [u8; 32]);

impl OwnerRecoverySecret {
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl std::fmt::Debug for OwnerRecoverySecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OwnerRecoverySecret(redacted)")
    }
}

/// The Backup-key-wrap derivation of a Recovery Key (ADR-0050). Debug output
/// does not reveal it, and it is zeroed on drop.
pub struct BackupWrapKey([u8; 32]);

impl std::fmt::Debug for BackupWrapKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BackupWrapKey(redacted)")
    }
}

impl Drop for BackupWrapKey {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

impl BackupWrapKey {
    /// The key's bytes, for tests that check nothing keeps or sends them.
    #[cfg(any(test, feature = "test-support"))]
    pub fn expose_for_test(&self) -> &[u8; 32] {
        &self.0
    }

    /// The X25519 key pair this derivation names (RFC 9180 `DeriveKeyPair`).
    fn key_pair(&self) -> ([u8; 32], [u8; 32]) {
        hpke::derive_key_pair(&self.0)
    }

    /// What the Controller keeps to wrap each new Backup key generation
    /// ([`wrap_to_recovery_key`]) without being able to unwrap one.
    pub fn public_key(&self) -> [u8; 32] {
        self.key_pair().1
    }

    /// Unwraps what [`wrap_to_recovery_key`] made to this key's public half
    /// under the same `context`.
    pub fn unwrap(&self, context: &[u8], wrapped: &[u8]) -> Result<Vec<u8>, HpkeError> {
        if wrapped.len() < KEY_LEN {
            return Err(HpkeError::DecryptFailed);
        }
        let (enc, ciphertext) = wrapped.split_at(KEY_LEN);
        let enc: [u8; KEY_LEN] = enc.try_into().expect("split at KEY_LEN");
        let (mut secret, _) = self.key_pair();
        let opened = hpke::setup_base_receiver(&enc, &secret, BACKUP_WRAP_LABEL)
            .and_then(|mut ctx| ctx.open(context, ciphertext));
        secret.fill(0);
        opened
    }
}

/// Wraps `secret` (a Backup private key) to the public half of a Recovery
/// Key's Backup-wrap derivation ([`BackupWrapKey::public_key`]), bound to
/// `context` (the Controller ID and key generation). HPKE base mode, so only
/// a typed Recovery Key unwraps it. The result is `enc || ciphertext`.
pub fn wrap_to_recovery_key(
    recovery_public_key: &[u8; KEY_LEN],
    context: &[u8],
    secret: &[u8],
) -> Result<Vec<u8>, HpkeError> {
    let (enc, mut ctx) = hpke::setup_base_sender(recovery_public_key, BACKUP_WRAP_LABEL)?;
    let mut out = enc.to_vec();
    out.extend(ctx.seal(context, secret));
    Ok(out)
}

/// Whether `typed` is the Recovery Key `kept` was derived from, in constant time.
pub fn matches(kept: &OwnerRecoverySecret, typed: &RecoveryKey) -> bool {
    kept.0.ct_eq(&typed.owner_recovery_secret().0).into()
}

fn first_owner_aad(controller_id: &str, access_client_id: &str) -> Vec<u8> {
    lv_cat(&[
        FIRST_OWNER_LABEL,
        controller_id.as_bytes(),
        access_client_id.as_bytes(),
    ])
}

/// Encrypts the Recovery Key for the first Owner's Access Client under
/// `reply_key`, which both sides export from the claim's pair request
/// ([`FIRST_OWNER_EXPORT`]). The key is used once, so the nonce is zero.
pub fn seal_for_first_owner(
    reply_key: &[u8; KEY_LEN],
    controller_id: &str,
    access_client_id: &str,
    key: &RecoveryKey,
) -> Vec<u8> {
    hpke::aead_seal(
        reply_key,
        &[0u8; NONCE_LEN],
        &first_owner_aad(controller_id, access_client_id),
        &key.0,
    )
}

/// The Access Client's side of [`seal_for_first_owner`].
pub fn open_for_first_owner(
    reply_key: &[u8; KEY_LEN],
    controller_id: &str,
    access_client_id: &str,
    sealed: &[u8],
) -> Result<RecoveryKey, HpkeError> {
    let bytes = hpke::aead_open(
        reply_key,
        &[0u8; NONCE_LEN],
        &first_owner_aad(controller_id, access_client_id),
        sealed,
    )?;
    let bytes: [u8; RECOVERY_KEY_LEN] = bytes.try_into().map_err(|_| HpkeError::DecryptFailed)?;
    Ok(RecoveryKey(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> RecoveryKey {
        RecoveryKey::from_bytes(core::array::from_fn(|i| i as u8))
    }

    #[test]
    fn a_recovery_key_is_written_in_eight_groups_of_four_and_reads_back() {
        let shown = key().to_display();
        assert_eq!(shown, "000G-40R4-0M30-E209-185G-R38E-1W81-24GK");
        let typed = shown.to_lowercase().replace('-', " ").replace('0', "o");
        assert_eq!(
            RecoveryKey::parse(&typed).unwrap().as_bytes(),
            key().as_bytes()
        );
        let generated = RecoveryKey::generate();
        assert_eq!(
            RecoveryKey::parse(&generated.to_display())
                .unwrap()
                .as_bytes(),
            generated.as_bytes()
        );
    }

    #[test]
    fn malformed_recovery_keys_are_refused() {
        let shown = key().to_display();
        for bad in [
            "",
            &shown[..shown.len() - 1],
            &format!("{shown}0"),
            &shown.replace('G', "U"),
        ] {
            assert_eq!(
                RecoveryKey::parse(bad).unwrap_err(),
                InvalidRecoveryKey,
                "{bad}"
            );
        }
    }

    #[test]
    fn owner_recovery_and_backup_wrap_are_separate_derivations() {
        let key = key();
        let owner = key.owner_recovery_secret();
        let wrap = key.backup_wrap_key();
        assert_ne!(owner.as_bytes(), wrap.expose_for_test());
        assert_ne!(owner.as_bytes()[..RECOVERY_KEY_LEN], key.as_bytes()[..]);
        assert!(matches(&owner, &key));
        assert!(!matches(&owner, &RecoveryKey::generate()));
    }

    #[test]
    fn the_backup_wrap_key_wraps_a_secret_only_its_own_recovery_key_unwraps() {
        let public = key().backup_wrap_key().public_key();
        let wrapped = wrap_to_recovery_key(&public, b"ctx", b"backup private key").unwrap();
        assert_eq!(
            key().backup_wrap_key().unwrap(b"ctx", &wrapped).unwrap(),
            b"backup private key"
        );
        assert!(key().backup_wrap_key().unwrap(b"other", &wrapped).is_err());
        assert!(
            RecoveryKey::generate()
                .backup_wrap_key()
                .unwrap(b"ctx", &wrapped)
                .is_err()
        );
    }

    /// The shared vectors the TypeScript twin builds
    /// (`build-recovery-key-vectors.ts`).
    #[test]
    fn matches_the_shared_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/relay-crypto/recovery-keys.json"
        );
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let s = |value: &serde_json::Value| value.as_str().unwrap().to_string();
        let h = |value: &serde_json::Value| hex::decode(value.as_str().unwrap()).unwrap();

        let key = RecoveryKey::parse(&s(&v["typed"])).unwrap();
        assert_eq!(key.as_bytes().to_vec(), h(&v["key"]));
        assert_eq!(key.to_display(), s(&v["shown"]));
        assert_eq!(
            key.owner_recovery_secret().as_bytes().to_vec(),
            h(&v["ownerRecoverySecret"])
        );
        assert_eq!(
            key.backup_wrap_key().expose_for_test().to_vec(),
            h(&v["backupWrapKey"])
        );
        let first = &v["firstOwner"];
        let reply_key: [u8; KEY_LEN] = h(&first["replyKey"]).try_into().unwrap();
        assert_eq!(
            seal_for_first_owner(
                &reply_key,
                &s(&first["controllerId"]),
                &s(&first["accessClientId"]),
                &key
            ),
            h(&first["sealed"])
        );
    }

    #[test]
    fn the_first_owner_reply_opens_only_for_its_access_client() {
        let reply_key = [9u8; KEY_LEN];
        let sealed = seal_for_first_owner(&reply_key, "nemu_1", "client-1", &key());
        let opened = open_for_first_owner(&reply_key, "nemu_1", "client-1", &sealed).unwrap();
        assert_eq!(opened.as_bytes(), key().as_bytes());
        assert!(open_for_first_owner(&reply_key, "nemu_1", "client-2", &sealed).is_err());
        assert!(open_for_first_owner(&[8u8; KEY_LEN], "nemu_1", "client-1", &sealed).is_err());
    }
}
