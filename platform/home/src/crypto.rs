use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{SigningKey, VerifyingKey};
use rand::Rng;
use sha2::{Digest, Sha256};

pub(crate) fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(digest)
}

pub(crate) fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

const CONTROLLER_ID_LABEL: &[u8] = b"nemu-controller-id-v1";

/// The Controller ID derived from the Controller's first Ed25519 identity
/// key (ADR-0041). `@nemu/protocol` relay-crypto has the TypeScript twin;
/// both are pinned by the `controllerId` wire vector.
pub fn derive_controller_id(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(crate::relay_crypto::wire::lv_cat(&[
        CONTROLLER_ID_LABEL,
        public_key,
    ]));
    format!("nemu_{}", hex::encode(&digest[..16]))
}

#[derive(Clone)]
pub struct ControllerKeypair {
    pub signing_key: SigningKey,
    pub public_key_b64: String,
    pub(crate) private_key_b64: String,
}

impl std::fmt::Debug for ControllerKeypair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControllerKeypair")
            .field("public_key_b64", &self.public_key_b64)
            .field("private_key_b64", &"***")
            .finish()
    }
}

impl ControllerKeypair {
    pub fn generate() -> Self {
        let signing_key = SigningKey::generate(&mut rand::rng());
        Self::from_signing_key(signing_key)
    }

    pub(crate) fn from_private_key_b64(private_key_b64: &str) -> Result<Self, String> {
        let bytes = BASE64
            .decode(private_key_b64)
            .map_err(|e| format!("invalid private key encoding: {e}"))?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "private key must be 32 bytes".to_string())?;
        Ok(Self::from_signing_key(SigningKey::from_bytes(&arr)))
    }

    fn from_signing_key(signing_key: SigningKey) -> Self {
        let verifying: VerifyingKey = signing_key.verifying_key();
        Self {
            public_key_b64: BASE64.encode(verifying.as_bytes()),
            private_key_b64: BASE64.encode(signing_key.to_bytes()),
            signing_key,
        }
    }
}

/// The Controller's X25519 key. Access Clients encrypt Relay requests to it
/// (ADR-0001) and pin its public half during pairing (ADR-0037).
#[derive(Clone)]
pub struct ControllerEncryptionKey {
    pub secret_key: [u8; 32],
    pub public_key: [u8; 32],
}

impl std::fmt::Debug for ControllerEncryptionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControllerEncryptionKey")
            .field("public_key", &BASE64.encode(self.public_key))
            .field("secret_key", &"***")
            .finish()
    }
}

impl ControllerEncryptionKey {
    pub fn generate() -> Self {
        let mut secret_key = [0u8; 32];
        rand::rng().fill_bytes(&mut secret_key);
        Self::from_secret_key(secret_key)
    }

    pub(crate) fn from_secret_key(secret_key: [u8; 32]) -> Self {
        Self {
            public_key: crate::relay_crypto::hpke::public_key(&secret_key),
            secret_key,
        }
    }

    pub(crate) fn from_private_key_b64(private_key_b64: &str) -> Result<Self, String> {
        let bytes = BASE64
            .decode(private_key_b64)
            .map_err(|e| format!("invalid encryption key encoding: {e}"))?;
        let secret_key: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "encryption key must be 32 bytes".to_string())?;
        Ok(Self::from_secret_key(secret_key))
    }

    pub(crate) fn private_key_b64(&self) -> String {
        BASE64.encode(self.secret_key)
    }

    pub(crate) fn public_key_b64(&self) -> String {
        BASE64.encode(self.public_key)
    }
}
