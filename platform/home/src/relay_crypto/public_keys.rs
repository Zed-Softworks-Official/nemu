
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

#[cfg(test)]
mod tests {
    use ed25519_dalek::SigningKey;

    use super::*;

    #[test]
    fn small_order_keys_are_refused() {
        let identity = {
            let mut bytes = [0u8; 32];
            bytes[0] = 1;
            bytes
        };
        assert!(!acceptable_signing_key(&identity));
        assert!(!acceptable_encryption_key(&[0u8; 32]));
        assert!(!acceptable_encryption_key(&identity));

        let signing = SigningKey::from_bytes(&[7u8; 32]);
        assert!(acceptable_signing_key(&signing.verifying_key().to_bytes()));
        let encryption = crate::relay_crypto::hpke::public_key(&[9u8; 32]);
        assert!(acceptable_encryption_key(&encryption));
    }
}
