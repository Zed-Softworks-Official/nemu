//! The Backup key halves (ADR-0050). Core keeps every generation; the
//! Archiver gets the public half for a backup, and the private half only for
//! the one restore job it was given with.

use curve25519_dalek::montgomery::MontgomeryPoint;
use subtle::ConstantTimeEq;

/// The Backup public key of one generation. Backups are encrypted to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackupPublicKey {
    pub key: [u8; 32],
    pub generation: u32,
}

/// The Backup private key of one generation. Its bytes are wiped when it is
/// dropped.
pub struct BackupPrivateKey {
    secret: [u8; 32],
    generation: u32,
}

impl BackupPrivateKey {
    pub fn new(secret: [u8; 32], generation: u32) -> Self {
        Self { secret, generation }
    }

    pub fn generation(&self) -> u32 {
        self.generation
    }

    pub fn public_key(&self) -> BackupPublicKey {
        BackupPublicKey {
            key: MontgomeryPoint::mul_base_clamped(self.secret).to_bytes(),
            generation: self.generation,
        }
    }

    /// The private half's bytes, for Core to keep and hand over.
    pub fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    /// The X25519 shared secret with `public`. `None` for a low-order key.
    pub(crate) fn agree(&self, public: &[u8; 32]) -> Option<[u8; 32]> {
        agree(&self.secret, public)
    }
}

impl std::fmt::Debug for BackupPrivateKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackupPrivateKey")
            .field("generation", &self.generation)
            .finish_non_exhaustive()
    }
}

impl Drop for BackupPrivateKey {
    fn drop(&mut self) {
        wipe(&mut self.secret);
    }
}

/// Zeroes key material in a way the compiler can't skip.
pub fn wipe(bytes: &mut [u8]) {
    for byte in bytes.iter_mut() {
        // SAFETY: `byte` is a valid, aligned, exclusive reference into `bytes`.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

pub(crate) fn agree(secret: &[u8; 32], public: &[u8; 32]) -> Option<[u8; 32]> {
    let shared = MontgomeryPoint(*public).mul_clamped(*secret).to_bytes();
    if bool::from(shared.ct_eq(&[0u8; 32])) {
        None
    } else {
        Some(shared)
    }
}

pub(crate) fn public_of(secret: &[u8; 32]) -> [u8; 32] {
    MontgomeryPoint::mul_base_clamped(*secret).to_bytes()
}
