use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::montgomery::MontgomeryPoint;

pub(crate) fn acceptable_signing_key(key: &[u8; 32]) -> bool {
    CompressedEdwardsY(*key).decompress().is_some_and(|point| {
        point.compress().to_bytes() == *key && !point.is_small_order() && point.is_torsion_free()
    })
}

pub(crate) fn acceptable_encryption_key(key: &[u8; 32]) -> bool {
    MontgomeryPoint(*key)
        .to_edwards(0)
        .is_some_and(|point| !point.is_small_order())
}
