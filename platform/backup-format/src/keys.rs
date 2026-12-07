
use curve25519_dalek::montgomery::MontgomeryPoint;
use subtle::ConstantTimeEq;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackupPublicKey {
    pub key: [u8; 32],
    pub generation: u32,
}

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

    pub fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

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
