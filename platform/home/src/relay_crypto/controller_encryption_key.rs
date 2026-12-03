//! The Controller's X25519 encryption key, signed by its Ed25519 identity
//! key (ADR-0046, NEM-379).
//!
//! A Channel handoff reply reaches the new dashboard through the approving
//! dashboard. The new dashboard checks the identity key against the
//! Controller ID (ADR-0041), and this signature binds the encryption key to
//! it, so the approver can't swap in a key of its own. The signed bytes are
//!
//! ```text
//! lv_cat("nemu-controller-encryption-key-v1", controllerId, identityKey,
//!        encryptionKey)
//! ```
//!
//! The TypeScript twin is `@nemu/protocol/relay-crypto`'s
//! `controller-encryption-key.ts`; both are pinned by the shared wire vectors.

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::Serialize;

use super::public_keys::acceptable_encryption_key;
use super::wire::{b64url_decode_32, b64url_decode_64, b64url_encode, lv_cat};

const LABEL: &[u8] = b"nemu-controller-encryption-key-v1";

/// The encryption key and its signature, base64url, as a reply carries them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedEncryptionKey {
    pub controller_encryption_key: String,
    pub controller_encryption_key_signature: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum EncryptionKeyRejection {
    #[error("malformed")]
    Malformed,
    #[error("bad_signature")]
    BadSignature,
}

fn message(controller_id: &str, identity_key: &[u8; 32], encryption_key: &[u8; 32]) -> Vec<u8> {
    lv_cat(&[
        LABEL,
        controller_id.as_bytes(),
        identity_key,
        encryption_key,
    ])
}

pub fn sign_encryption_key(
    key: &SigningKey,
    controller_id: &str,
    encryption_key: &[u8; 32],
) -> SignedEncryptionKey {
    let identity_key = key.verifying_key().to_bytes();
    let signature = key.sign(&message(controller_id, &identity_key, encryption_key));
    SignedEncryptionKey {
        controller_encryption_key: b64url_encode(encryption_key),
        controller_encryption_key_signature: b64url_encode(&signature.to_bytes()),
    }
}

/// Returns the encryption key when `identity_key` signed it for
/// `controller_id`. The caller checks that the Controller ID derives from
/// `identity_key`.
pub fn verify_encryption_key(
    controller_id: &str,
    identity_key: &[u8; 32],
    encryption_key: &str,
    signature: &str,
) -> Result<[u8; 32], EncryptionKeyRejection> {
    let encryption_key = b64url_decode_32(encryption_key)
        .filter(acceptable_encryption_key)
        .ok_or(EncryptionKeyRejection::Malformed)?;
    let signature = b64url_decode_64(signature).ok_or(EncryptionKeyRejection::Malformed)?;
    VerifyingKey::from_bytes(identity_key)
        .and_then(|key| {
            key.verify_strict(
                &message(controller_id, identity_key, &encryption_key),
                &Signature::from_bytes(&signature),
            )
        })
        .map_err(|_| EncryptionKeyRejection::BadSignature)?;
    Ok(encryption_key)
}
