//! Controller authentication to Convex (ADR-0009, NEM-134).
//!
//! Convex issues a fresh single-use nonce, and the Controller signs it with
//! its Ed25519 Controller identity key. Registration signs over the key being
//! registered, so the first registration of a Controller ID binds it to that
//! key; a Controller session signs over the Controller ID and the nonce, and
//! Convex checks it against the registered key. The TypeScript twin is
//! `@nemu/protocol/relay-crypto`'s `controller-auth.ts`.
//!
//! The signed bytes are `lv_cat("nemu-controller-register-v1", controllerId,
//! publicKey, name, lanIp, nonce)` and `lv_cat("nemu-controller-session-v1",
//! controllerId, nonce)`, with `lanIp` empty when the Controller has none.

use ed25519_dalek::{Signer, SigningKey};

use super::wire::lv_cat;

pub(crate) const REGISTER_LABEL: &[u8] = b"nemu-controller-register-v1";
pub(crate) const SESSION_LABEL: &[u8] = b"nemu-controller-session-v1";
/// Convex's challenge nonces are this many bytes.
pub const NONCE_LEN: usize = 32;

#[derive(Debug, Clone, Copy)]
pub struct Registration<'a> {
    pub controller_id: &'a str,
    /// The Ed25519 Controller identity key being registered.
    pub public_key: &'a [u8; 32],
    pub name: &'a str,
    /// The Controller's LAN address, or `""` when it has none.
    pub lan_ip: &'a str,
    pub nonce: &'a [u8],
}

#[derive(Debug, Clone, Copy)]
pub struct SessionChallenge<'a> {
    pub controller_id: &'a str,
    pub nonce: &'a [u8],
}

pub fn registration_message(registration: &Registration<'_>) -> Vec<u8> {
    lv_cat(&[
        REGISTER_LABEL,
        registration.controller_id.as_bytes(),
        registration.public_key,
        registration.name.as_bytes(),
        registration.lan_ip.as_bytes(),
        registration.nonce,
    ])
}

pub fn session_message(challenge: &SessionChallenge<'_>) -> Vec<u8> {
    lv_cat(&[
        SESSION_LABEL,
        challenge.controller_id.as_bytes(),
        challenge.nonce,
    ])
}

pub fn sign_registration(key: &SigningKey, registration: &Registration<'_>) -> [u8; 64] {
    key.sign(&registration_message(registration)).to_bytes()
}

pub fn sign_session(key: &SigningKey, challenge: &SessionChallenge<'_>) -> [u8; 64] {
    key.sign(&session_message(challenge)).to_bytes()
}

/// Strict verification, as Convex does it. Core only signs; kept for the
/// wire vectors and the fake Convex in tests.
#[cfg(any(test, feature = "test-support"))]
pub fn verify(key: &[u8; 32], message: &[u8], signature: &[u8]) -> bool {
    use ed25519_dalek::{Signature, VerifyingKey};
    let Ok(signature) = <[u8; 64]>::try_from(signature) else {
        return false;
    };
    VerifyingKey::from_bytes(key).is_ok_and(|key| {
        key.verify_strict(message, &Signature::from_bytes(&signature))
            .is_ok()
    })
}
