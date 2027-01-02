use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::ReleaseChannel;

pub const RELEASE_SERVICES: [&str; 6] = [
    "mosquitto",
    "zigbee2mqtt",
    "nemu-matter",
    "postgres",
    "nemu-core",
    "valkey",
];

pub(crate) const STACK_FILES: [&str; 2] = ["docker-compose.yml", "mosquitto/mosquitto.conf"];

pub const CANARY_CONVEX_STACK_PATH: &str = "channel/canary-convex-site-url";

pub fn canary_convex_site_url(manifest: &ReleaseManifest) -> Option<String> {
    manifest
        .stack_files
        .iter()
        .find(|file| file.path == CANARY_CONVEX_STACK_PATH)
        .map(|file| file.contents.trim().to_string())
        .filter(|url| url.starts_with("https://"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceImage {
    pub service: String,
    pub image: String,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StackFile {
    pub path: String,
    pub contents: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingMigration {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdaterBinaries {
    pub amd64: String,
    pub arm64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReleaseManifest {
    pub platform_version: String,
    pub services: Vec<ServiceImage>,
    pub stack_files: Vec<StackFile>,
    pub migrations: Vec<SettingMigration>,
    pub updater: UpdaterBinaries,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_pin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hotfix: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignedReleaseManifest {
    pub manifest: ReleaseManifest,
    pub signature: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct SignedBody<'a> {
    #[serde(borrow)]
    pub(crate) manifest: &'a RawValue,
    pub(crate) signature: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ManifestError {
    #[error("the release manifest could not be read")]
    Unreadable,
    #[error("the release signature does not verify")]
    Signature,
    #[error("the release manifest does not pin every service")]
    Unpinned,
    #[error("the release manifest does not name the stack files and updater binaries")]
    Incomplete,
    #[error("the next wrapper pin is not a release-signing public key")]
    Pin,
    #[error("the release manifest is for Platform version {0}")]
    OtherVersion(String),
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum ManifestHostError {
    #[error("{0}")]
    Unavailable(String),
}

pub trait ManifestHost: Send + Sync {
    fn fetch(&self, channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError>;
}

pub struct MissingManifestHost;

impl ManifestHost for MissingManifestHost {
    fn fetch(&self, _channel: ReleaseChannel) -> Result<Option<Vec<u8>>, ManifestHostError> {
        Ok(None)
    }
}

pub fn manifest_signing_bytes(manifest: &ReleaseManifest) -> Vec<u8> {
    serde_json::to_vec(manifest).expect("release manifest serializes")
}

pub fn sign_manifest(manifest: &ReleaseManifest, key: &SigningKey) -> Vec<u8> {
    let signature = key.sign(&manifest_signing_bytes(manifest));
    let signed = SignedReleaseManifest {
        manifest: manifest.clone(),
        signature: BASE64.encode(signature.to_bytes()),
    };
    serde_json::to_vec(&signed).expect("signed release manifest serializes")
}

pub fn verify_manifest(
    bytes: &[u8],
    release_key: &VerifyingKey,
) -> Result<ReleaseManifest, ManifestError> {
    let signed: SignedReleaseManifest =
        serde_json::from_slice(bytes).map_err(|_| ManifestError::Unreadable)?;
    let message = manifest_signing_bytes(&signed.manifest);
    if !signature_verifies(&message, &signed.signature, release_key) {
        return Err(ManifestError::Signature);
    }
    if let Some(pin) = &signed.manifest.next_pin {
        parse_next_pin(pin)?;
    }
    if !pins_every_service(&signed.manifest) {
        return Err(ManifestError::Unpinned);
    }
    if !names_release_files(&signed.manifest) {
        return Err(ManifestError::Incomplete);
    }
    Ok(signed.manifest)
}

pub(crate) fn signed_body<'a>(
    bytes: &'a [u8],
    release_key: &VerifyingKey,
) -> Result<&'a str, ManifestError> {
    let signed: SignedBody<'a> =
        serde_json::from_slice(bytes).map_err(|_| ManifestError::Unreadable)?;
    let body = signed.manifest.get();
    if !signature_verifies(body.as_bytes(), &signed.signature, release_key) {
        return Err(ManifestError::Signature);
    }
    Ok(body)
}

pub fn verified_release_body<'a>(
    bytes: &'a [u8],
    release_key: &VerifyingKey,
    expected_version: Option<&str>,
) -> Result<&'a str, ManifestError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OfAnyAge {
        platform_version: String,
    }

    let body = signed_body(bytes, release_key)?;
    let OfAnyAge { platform_version } =
        serde_json::from_str(body).map_err(|_| ManifestError::Unreadable)?;
    if expected_version.is_some_and(|expected| expected != platform_version) {
        return Err(ManifestError::OtherVersion(platform_version));
    }
    Ok(body)
}

pub(crate) fn signature_verifies(
    message: &[u8],
    encoded_signature: &str,
    release_key: &VerifyingKey,
) -> bool {
    BASE64
        .decode(encoded_signature.trim())
        .ok()
        .and_then(|bytes| Signature::from_slice(&bytes).ok())
        .is_some_and(|signature| release_key.verify(message, &signature).is_ok())
}

pub(crate) fn parse_next_pin(encoded: &str) -> Result<VerifyingKey, ManifestError> {
    public_key_from_base64(encoded).ok_or(ManifestError::Pin)
}

pub fn public_key_from_base64(encoded: &str) -> Option<VerifyingKey> {
    let bytes = BASE64.decode(encoded.trim()).ok()?;
    VerifyingKey::from_bytes(&bytes.try_into().ok()?).ok()
}

fn pins_every_service(manifest: &ReleaseManifest) -> bool {
    let listed_are_pinned = manifest.services.iter().all(|service| {
        !service.service.is_empty()
            && is_sha256_digest(&service.digest)
            && image_is_repository(&service.image)
    });
    let required_once = RELEASE_SERVICES.iter().all(|required| {
        manifest
            .services
            .iter()
            .filter(|service| service.service == *required)
            .count()
            == 1
    });
    listed_are_pinned && required_once
}

fn names_release_files(manifest: &ReleaseManifest) -> bool {
    let stacks = STACK_FILES.iter().all(|path| {
        manifest
            .stack_files
            .iter()
            .any(|file| file.path == *path && !file.contents.is_empty())
    });
    stacks && !manifest.updater.amd64.is_empty() && !manifest.updater.arm64.is_empty()
}

pub(crate) fn is_sha256_digest(digest: &str) -> bool {
    let Some(hex) = digest.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn image_is_repository(image: &str) -> bool {
    !image.is_empty() && !image.contains('@') && !image_names_a_tag(image)
}

pub(crate) fn image_names_a_tag(image: &str) -> bool {
    image.rsplit('/').next().unwrap_or(image).contains(':')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{other_signing_key, release_signing_key};

    fn signed(body: &str, key: &SigningKey) -> Vec<u8> {
        let signature = BASE64.encode(key.sign(body.as_bytes()).to_bytes());
        format!(r#"{{"manifest":{body},"signature":"{signature}"}}"#).into_bytes()
    }

    #[test]
    fn a_release_of_any_age_is_read_only_when_its_signature_and_version_match() {
        let key = release_signing_key().verifying_key();
        let body = r#"{"platformVersion":"0.1.4","services":[],"later":true}"#;
        let release = signed(body, &release_signing_key());

        for expected in [None, Some("0.1.4")] {
            assert_eq!(verified_release_body(&release, &key, expected), Ok(body));
        }
        assert_eq!(
            verified_release_body(&release, &key, Some("0.1.5")),
            Err(ManifestError::OtherVersion("0.1.4".to_string()))
        );
        let forged = signed(body, &other_signing_key());
        assert_eq!(
            verified_release_body(&forged, &key, None),
            Err(ManifestError::Signature)
        );
        let os = signed(
            r#"{"kind":"os","osVersion":"0.1.4"}"#,
            &release_signing_key(),
        );
        assert_eq!(
            verified_release_body(&os, &key, None),
            Err(ManifestError::Unreadable)
        );
    }
}
