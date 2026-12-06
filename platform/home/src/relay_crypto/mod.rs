//! Cryptographic building blocks for end-to-end encrypted Relay (ADR-0001)
//! and verified local pairing (ADR-0037).
//!
//! Every primitive here has a TypeScript twin in `@nemu/protocol/relay-crypto`.
//! Both implementations are checked against the shared wire vectors in
//! `packages/protocol/testdata/relay-crypto/vectors.json`, so a change to any
//! byte layout here must change both sides and regenerate the vectors.
//!
//! - [`cpace`]: CPace (draft-irtf-cfrg-cpace-21, ristretto255 + SHA-512),
//!   keyed by the Recovery Key, with both sides' public keys in the associated
//!   data and key confirmation in both directions.
//! - [`hpke`]: HPKE base mode (RFC 9180) with DHKEM(X25519, HKDF-SHA256),
//!   HKDF-SHA256 and ChaCha20-Poly1305.
//! - [`envelope`]: sealed Relay requests, responses and pushes.
//! - [`grant`]: Access grants as EdDSA JWS.
//! - [`invitation`]: signed Invitation projections.
//! - [`local_pairing`]: the signed pairing start and the sealed pair request
//!   of pairing without a Pairing code (ADR-0039).
//! - [`local_link_answer`]: the Controller's signed answer to a browser's
//!   Local link offer (ADR-0044).
//! - [`projection`]: signed Membership routing projections.
//! - [`controller_auth`]: the Controller's signed challenges to Convex.
//! - [`controller_encryption_key`]: the Controller's encryption key, signed
//!   by its identity key, for a Channel handoff reply (ADR-0046).
//! - [`replay`]: the 64-entry sliding counter window.
//! - [`public_keys`]: checks on Access Client public keys before Core binds
//!   them into an Access grant.
//!
//! Pairing (NEM-126) and sealed Relay requests (NEM-129) use them. Pushes
//! are NEM-132's, so their sealing is still unused outside tests.
#![cfg_attr(not(test), allow(dead_code))]

pub mod controller_auth;
pub mod controller_encryption_key;
pub mod cpace;
pub mod envelope;
pub mod grant;
pub mod hpke;
pub mod invitation;
pub mod local_link_answer;
pub mod local_pairing;
pub mod projection;
pub mod public_keys;
pub mod recovery_key;
pub mod replay;
pub mod wire;

#[cfg(test)]
mod vectors;
