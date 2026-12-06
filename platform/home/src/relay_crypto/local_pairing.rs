//! Local pairing without a Pairing code (ADR-0039, NEM-159).
//!
//! The TypeScript twin is `@nemu/protocol/relay-crypto`'s `local-pairing.ts`;
//! both are checked against the shared wire vectors.
//!
//! 1. **Start.** The Controller answers a new run with a signed start: the
//!    run ID, a fresh 32-byte nonce, its `controllerId`, its Ed25519 identity
//!    key and its X25519 encryption key, signed by the identity key over
//!
//!    ```text
//!    start = lv_cat("nemu-pairing-start-v1", runId, controllerId, nonce,
//!                   identityKey, encryptionKey)
//!    ```
//!
//!    The Access Client requires the identity key to equal the one Convex
//!    holds for that `controllerId` before it sends anything secret.
//!
//! 2. **Pair.** The Access Client HPKE-seals its pair request to the
//!    Controller's encryption key ([`hpke`]'s suite, info
//!    `"nemu-pair-request-v1"`, and `start` as associated data, so the
//!    ciphertext opens only for this run of this Controller). The plaintext
//!    is
//!
//!    ```text
//!    lv_cat("nemu-pair-request-payload-v1", nonce, pairingToken,
//!           signingKey, encryptionKey, label, proof)
//!    ```
//!
//!    where `proof` is the Access Client's Ed25519 signature, by the new
//!    `signingKey`, over
//!
//!    ```text
//!    lv_cat("nemu-pair-proof-v1", start, signingKey, encryptionKey, label,
//!           pairingToken)
//!    ```
//!
//! A Recovery Key run (ADR-0037) starts with the same signed start, and its
//! key exchange carries the Account's `nemu-pairing` token sealed the same
//! way (info `"nemu-recovery-token-v1"`, `start` as associated data), so a
//! passive listener on the Local link never sees the token. The plaintext is
//!
//! ```text
//! lv_cat("nemu-recovery-token-payload-v1", nonce, pairingToken)
//! ```
//!
//! Restore a Home (NEM-146) carries the Backup key or the Recovery Key the
//! same way after a signed start (info `"nemu-restore-key-v1"`, `start` as
//! associated data), so it never crosses the Home network in the clear:
//!
//! ```text
//! lv_cat("nemu-restore-key-payload-v1", nonce, kind, key)
//! ```
//!
//! where `kind` is `backupKey` (the 32-byte private key) or `recoveryKey`
//! (the Recovery Key as typed, UTF-8).
//!
//! Each label names one message and nothing else signs or seals under it.
//! The Controller takes the Account from the `nemu-pairing` token, which it
//! verifies itself; this module only opens and checks the envelope.

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};

use super::hpke;
use super::public_keys::{acceptable_encryption_key, acceptable_signing_key};
use super::recovery_key;
use super::wire::{b64url_decode, b64url_decode_32, b64url_encode, lv_cat, lv_split};

pub(crate) const START_LABEL: &[u8] = b"nemu-pairing-start-v1";
pub const REQUEST_INFO: &[u8] = b"nemu-pair-request-v1";
pub(crate) const PAYLOAD_LABEL: &[u8] = b"nemu-pair-request-payload-v1";
pub(crate) const PROOF_LABEL: &[u8] = b"nemu-pair-proof-v1";
pub const RECOVERY_TOKEN_INFO: &[u8] = b"nemu-recovery-token-v1";
pub(crate) const RECOVERY_TOKEN_LABEL: &[u8] = b"nemu-recovery-token-payload-v1";
pub const RESTORE_KEY_INFO: &[u8] = b"nemu-restore-key-v1";
pub(crate) const RESTORE_KEY_LABEL: &[u8] = b"nemu-restore-key-payload-v1";
const RESTORE_BACKUP_KEY: &[u8] = b"backupKey";
const RESTORE_RECOVERY_KEY: &[u8] = b"recoveryKey";
/// A typed Recovery Key, as UTF-8, with room for spacing.
const MAX_RECOVERY_KEY_BYTES: usize = 256;

/// A run's nonce is this many bytes.
pub const NONCE_LEN: usize = 32;
const MAX_ID_BYTES: usize = 256;
/// An Access Client label, as UTF-8.
pub(crate) const MAX_LABEL_BYTES: usize = 256;
/// A `nemu-pairing` token, as UTF-8.
pub(crate) const MAX_PAIRING_TOKEN_BYTES: usize = 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum PairRequestRejection {
    #[error("malformed")]
    Malformed,
    /// The request belongs to another run.
    #[error("wrong_run")]
    WrongRun,
    /// The request did not open under this run's key and transcript.
    #[error("decrypt_failed")]
    DecryptFailed,
    /// The Access Client sent a key Core never binds.
    #[error("weak_key")]
    WeakKey,
    /// The Access Client's proof did not verify.
    #[error("bad_signature")]
    BadSignature,
}

/// One pairing run, as the Controller started it.
#[derive(Debug, Clone, Copy)]
pub struct PairingStart<'a> {
    pub run_id: &'a str,
    pub controller_id: &'a str,
    pub nonce: &'a [u8; NONCE_LEN],
    /// The Controller's Ed25519 identity key.
    pub signing_key: &'a [u8; 32],
    /// The Controller's X25519 encryption key.
    pub encryption_key: &'a [u8; 32],
}

/// The `startPairing` answer: the Controller's signed start, base64url bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedPairingStart {
    pub(crate) run_id: String,
    pub(crate) controller_id: String,
    pub(crate) nonce: String,
    pub(crate) signing_key: String,
    pub(crate) encryption_key: String,
    pub(crate) signature: String,
}

/// The `pair` handshake's request, base64url bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedPairRequest {
    pub run_id: String,
    pub enc: String,
    pub ciphertext: String,
}

/// A Recovery Key run's `nemu-pairing` token, sealed to the run's signed
/// start. Base64url bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedRecoveryToken {
    pub enc: String,
    pub ciphertext: String,
}

/// Restore a Home's key, sealed to the run's signed start. Base64url bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedRestoreKey {
    pub enc: String,
    pub ciphertext: String,
}

/// The key Restore a Home opens a backup with.
pub enum RestoreKeyPayload {
    /// The Backup private key from an Owner's Access Client.
    BackupKey([u8; 32]),
    /// The Recovery Key as the Owner typed it.
    RecoveryKey(String),
}

impl std::fmt::Debug for RestoreKeyPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BackupKey(_) => f.write_str("BackupKey(redacted)"),
            Self::RecoveryKey(_) => f.write_str("RecoveryKey(redacted)"),
        }
    }
}

/// What the Access Client asks the Controller to bind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairRequest {
    /// The `nemu-pairing` token. Unverified here.
    pub pairing_token: String,
    pub signing_key: [u8; 32],
    pub encryption_key: [u8; 32],
    pub label: String,
}

impl PairRequest {
    fn in_bounds(&self) -> bool {
        (1..=MAX_PAIRING_TOKEN_BYTES).contains(&self.pairing_token.len())
            && (1..=MAX_LABEL_BYTES).contains(&self.label.len())
    }
}

/// The start transcript: what the Controller signs, and the request's AAD.
pub fn start_message(start: &PairingStart<'_>) -> Vec<u8> {
    lv_cat(&[
        START_LABEL,
        start.run_id.as_bytes(),
        start.controller_id.as_bytes(),
        start.nonce,
        start.signing_key,
        start.encryption_key,
    ])
}

pub(crate) fn sign_start(key: &SigningKey, start: &PairingStart<'_>) -> SignedPairingStart {
    let signature = key.sign(&start_message(start)).to_bytes();
    SignedPairingStart {
        run_id: start.run_id.to_string(),
        controller_id: start.controller_id.to_string(),
        nonce: b64url_encode(start.nonce),
        signing_key: b64url_encode(start.signing_key),
        encryption_key: b64url_encode(start.encryption_key),
        signature: b64url_encode(&signature),
    }
}

/// The bytes the Access Client signs with its new key.
pub fn proof_message(start: &PairingStart<'_>, request: &PairRequest) -> Vec<u8> {
    lv_cat(&[
        PROOF_LABEL,
        &start_message(start),
        &request.signing_key,
        &request.encryption_key,
        request.label.as_bytes(),
        request.pairing_token.as_bytes(),
    ])
}

/// The plaintext the Access Client seals.
pub fn encode_payload(
    start: &PairingStart<'_>,
    request: &PairRequest,
    proof: &[u8; 64],
) -> Vec<u8> {
    lv_cat(&[
        PAYLOAD_LABEL,
        start.nonce,
        request.pairing_token.as_bytes(),
        &request.signing_key,
        &request.encryption_key,
        request.label.as_bytes(),
        proof,
    ])
}

/// The Access Client's side, with the HPKE ephemeral key derived from
/// `ikm_e`. Core never pairs as a client; the wire vectors use it.
pub fn seal_with_ikm(
    start: &PairingStart<'_>,
    request: &PairRequest,
    access_client_key: &SigningKey,
    ikm_e: &[u8],
) -> Result<SealedPairRequest, PairRequestRejection> {
    seal_keeping_reply_key_with_ikm(start, request, access_client_key, ikm_e)
        .map(|(sealed, _)| sealed)
}

/// [`seal_with_ikm`], also returning the key the Controller encrypts the
/// First-Owner claim's Recovery Key under: exported from the request's HPKE
/// context ([`recovery_key::FIRST_OWNER_EXPORT`]), so only this Access
/// Client and the Controller know it.
pub fn seal_keeping_reply_key_with_ikm(
    start: &PairingStart<'_>,
    request: &PairRequest,
    access_client_key: &SigningKey,
    ikm_e: &[u8],
) -> Result<(SealedPairRequest, [u8; 32]), PairRequestRejection> {
    if !request.in_bounds() {
        return Err(PairRequestRejection::Malformed);
    }
    let proof = access_client_key
        .sign(&proof_message(start, request))
        .to_bytes();
    let (enc, mut ctx) =
        hpke::setup_base_sender_with_ikm(start.encryption_key, REQUEST_INFO, ikm_e)
            .map_err(|_| PairRequestRejection::Malformed)?;
    let ciphertext = ctx.seal(
        &start_message(start),
        &encode_payload(start, request, &proof),
    );
    let mut reply_key = [0u8; 32];
    ctx.export(recovery_key::FIRST_OWNER_EXPORT, &mut reply_key);
    Ok((
        SealedPairRequest {
            run_id: start.run_id.to_string(),
            enc: b64url_encode(&enc),
            ciphertext: b64url_encode(&ciphertext),
        },
        reply_key,
    ))
}

/// Opens an untrusted request against the run this Controller started and
/// checks the Access Client's proof. The checks run in a fixed order, as the
/// TypeScript twin's do: shape, run, decryption, payload, nonce, keys, proof.
pub(crate) fn open(
    sealed: &SealedPairRequest,
    start: &PairingStart<'_>,
    controller_encryption_secret: &[u8; 32],
) -> Result<PairRequest, PairRequestRejection> {
    open_keeping_reply_key(sealed, start, controller_encryption_secret).map(|(request, _)| request)
}

/// [`open`], also returning the reply key of
/// [`seal_keeping_reply_key_with_ikm`].
pub(crate) fn open_keeping_reply_key(
    sealed: &SealedPairRequest,
    start: &PairingStart<'_>,
    controller_encryption_secret: &[u8; 32],
) -> Result<(PairRequest, [u8; 32]), PairRequestRejection> {
    if !(1..=MAX_ID_BYTES).contains(&sealed.run_id.len()) {
        return Err(PairRequestRejection::Malformed);
    }
    if sealed.run_id != start.run_id {
        return Err(PairRequestRejection::WrongRun);
    }
    let enc = b64url_decode_32(&sealed.enc).ok_or(PairRequestRejection::Malformed)?;
    let ciphertext = b64url_decode(&sealed.ciphertext).ok_or(PairRequestRejection::Malformed)?;
    let mut reply_key = [0u8; 32];
    let payload = hpke::setup_base_receiver(&enc, controller_encryption_secret, REQUEST_INFO)
        .and_then(|mut ctx| {
            let payload = ctx.open(&start_message(start), &ciphertext)?;
            ctx.export(recovery_key::FIRST_OWNER_EXPORT, &mut reply_key);
            Ok(payload)
        })
        .map_err(|_| PairRequestRejection::DecryptFailed)?;

    let parts = lv_split(&payload).ok_or(PairRequestRejection::Malformed)?;
    let [
        label,
        nonce,
        token,
        signing_key,
        encryption_key,
        name,
        proof,
    ] = parts[..]
    else {
        return Err(PairRequestRejection::Malformed);
    };
    if label != PAYLOAD_LABEL || nonce.len() != NONCE_LEN {
        return Err(PairRequestRejection::Malformed);
    }
    let (Ok(signing_key), Ok(encryption_key), Ok(proof)) = (
        <[u8; 32]>::try_from(signing_key),
        <[u8; 32]>::try_from(encryption_key),
        <[u8; 64]>::try_from(proof),
    ) else {
        return Err(PairRequestRejection::Malformed);
    };
    let (Ok(pairing_token), Ok(label)) = (std::str::from_utf8(token), std::str::from_utf8(name))
    else {
        return Err(PairRequestRejection::Malformed);
    };
    let request = PairRequest {
        pairing_token: pairing_token.to_string(),
        signing_key,
        encryption_key,
        label: label.to_string(),
    };
    if !request.in_bounds() {
        return Err(PairRequestRejection::Malformed);
    }
    if nonce != start.nonce {
        return Err(PairRequestRejection::WrongRun);
    }
    if !acceptable_signing_key(&request.signing_key)
        || !acceptable_encryption_key(&request.encryption_key)
    {
        return Err(PairRequestRejection::WeakKey);
    }
    let verifying = VerifyingKey::from_bytes(&request.signing_key)
        .map_err(|_| PairRequestRejection::WeakKey)?;
    verifying
        .verify_strict(
            &proof_message(start, &request),
            &Signature::from_bytes(&proof),
        )
        .map_err(|_| PairRequestRejection::BadSignature)?;
    Ok((request, reply_key))
}

/// The Access Client's side of a Recovery Key run's token, with the HPKE
/// ephemeral key derived from `ikm_e`. Core never seals one; the wire
/// vectors and tests use it, so it seals any token, even an empty one.
pub fn seal_recovery_token_with_ikm(
    start: &PairingStart<'_>,
    pairing_token: &str,
    ikm_e: &[u8],
) -> Result<SealedRecoveryToken, PairRequestRejection> {
    let (enc, mut ctx) =
        hpke::setup_base_sender_with_ikm(start.encryption_key, RECOVERY_TOKEN_INFO, ikm_e)
            .map_err(|_| PairRequestRejection::Malformed)?;
    let ciphertext = ctx.seal(
        &start_message(start),
        &lv_cat(&[RECOVERY_TOKEN_LABEL, start.nonce, pairing_token.as_bytes()]),
    );
    Ok(SealedRecoveryToken {
        enc: b64url_encode(&enc),
        ciphertext: b64url_encode(&ciphertext),
    })
}

/// The Access Client's side of Restore a Home's key, with the HPKE
/// ephemeral key derived from `ikm_e`.
pub fn seal_restore_key_with_ikm(
    start: &PairingStart<'_>,
    key: &RestoreKeyPayload,
    ikm_e: &[u8],
) -> Result<SealedRestoreKey, PairRequestRejection> {
    let (enc, mut ctx) =
        hpke::setup_base_sender_with_ikm(start.encryption_key, RESTORE_KEY_INFO, ikm_e)
            .map_err(|_| PairRequestRejection::Malformed)?;
    let (kind, bytes): (&[u8], &[u8]) = match key {
        RestoreKeyPayload::BackupKey(key) => (RESTORE_BACKUP_KEY, key),
        RestoreKeyPayload::RecoveryKey(typed) => (RESTORE_RECOVERY_KEY, typed.as_bytes()),
    };
    let ciphertext = ctx.seal(
        &start_message(start),
        &lv_cat(&[RESTORE_KEY_LABEL, start.nonce, kind, bytes]),
    );
    Ok(SealedRestoreKey {
        enc: b64url_encode(&enc),
        ciphertext: b64url_encode(&ciphertext),
    })
}

/// Opens Restore a Home's sealed key against the run this Controller
/// started.
pub(crate) fn open_restore_key(
    sealed: &SealedRestoreKey,
    start: &PairingStart<'_>,
    controller_encryption_secret: &[u8; 32],
) -> Result<RestoreKeyPayload, PairRequestRejection> {
    let enc = b64url_decode_32(&sealed.enc).ok_or(PairRequestRejection::Malformed)?;
    let ciphertext = b64url_decode(&sealed.ciphertext).ok_or(PairRequestRejection::Malformed)?;
    let payload = hpke::setup_base_receiver(&enc, controller_encryption_secret, RESTORE_KEY_INFO)
        .and_then(|mut ctx| ctx.open(&start_message(start), &ciphertext))
        .map_err(|_| PairRequestRejection::DecryptFailed)?;
    let parts = lv_split(&payload).ok_or(PairRequestRejection::Malformed)?;
    let [label, nonce, kind, key] = parts[..] else {
        return Err(PairRequestRejection::Malformed);
    };
    if label != RESTORE_KEY_LABEL {
        return Err(PairRequestRejection::Malformed);
    }
    if nonce != start.nonce {
        return Err(PairRequestRejection::WrongRun);
    }
    match kind {
        RESTORE_BACKUP_KEY => <[u8; 32]>::try_from(key)
            .map(RestoreKeyPayload::BackupKey)
            .map_err(|_| PairRequestRejection::Malformed),
        RESTORE_RECOVERY_KEY if key.len() <= MAX_RECOVERY_KEY_BYTES => std::str::from_utf8(key)
            .map(|typed| RestoreKeyPayload::RecoveryKey(typed.to_string()))
            .map_err(|_| PairRequestRejection::Malformed),
        _ => Err(PairRequestRejection::Malformed),
    }
}

/// Opens a Recovery Key run's sealed token against the run this Controller
/// started. The token is unverified here, and may be empty.
pub(crate) fn open_recovery_token(
    sealed: &SealedRecoveryToken,
    start: &PairingStart<'_>,
    controller_encryption_secret: &[u8; 32],
) -> Result<String, PairRequestRejection> {
    let enc = b64url_decode_32(&sealed.enc).ok_or(PairRequestRejection::Malformed)?;
    let ciphertext = b64url_decode(&sealed.ciphertext).ok_or(PairRequestRejection::Malformed)?;
    let payload =
        hpke::setup_base_receiver(&enc, controller_encryption_secret, RECOVERY_TOKEN_INFO)
            .and_then(|mut ctx| ctx.open(&start_message(start), &ciphertext))
            .map_err(|_| PairRequestRejection::DecryptFailed)?;
    let parts = lv_split(&payload).ok_or(PairRequestRejection::Malformed)?;
    let [label, nonce, token] = parts[..] else {
        return Err(PairRequestRejection::Malformed);
    };
    if label != RECOVERY_TOKEN_LABEL || token.len() > MAX_PAIRING_TOKEN_BYTES {
        return Err(PairRequestRejection::Malformed);
    }
    if nonce != start.nonce {
        return Err(PairRequestRejection::WrongRun);
    }
    std::str::from_utf8(token)
        .map(str::to_string)
        .map_err(|_| PairRequestRejection::Malformed)
}
