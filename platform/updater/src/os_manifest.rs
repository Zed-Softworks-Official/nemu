use std::collections::BTreeMap;
use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::value::{RawValue, to_raw_value};

use crate::manifest::signature_verifies;
use crate::version::PlatformVersion;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct OsVersion(PlatformVersion);

impl OsVersion {
    pub fn parse(version: &str) -> Option<Self> {
        PlatformVersion::parse(version)
            .filter(|version| !version.is_candidate())
            .map(Self)
    }

    pub(crate) fn first() -> Self {
        Self(PlatformVersion::plain(1, 0))
    }

    pub(crate) fn next_patch(self) -> Self {
        Self(self.0.next_patch())
    }
}

impl fmt::Display for OsVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl TryFrom<String> for OsVersion {
    type Error = String;

    fn try_from(version: String) -> Result<Self, String> {
        Self::parse(&version).ok_or_else(|| format!("{version} is not an OS version"))
    }
}

impl From<OsVersion> for String {
    fn from(version: OsVersion) -> Self {
        version.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OsFile {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OsBoardFiles {
    pub bundle: OsFile,
    pub image: OsFile,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsManifest {
    pub os_version: OsVersion,
    pub build: String,
    pub boards: BTreeMap<String, OsBoardFiles>,
    pub min_platform_version: PlatformVersion,
    pub withdrawn: Vec<OsVersion>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub served: Vec<OsVersion>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub urgent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Body {
    Os(OsManifest),
}

#[derive(Serialize, Deserialize)]
struct SignedOsManifest<'a> {
    #[serde(borrow)]
    manifest: &'a RawValue,
    signature: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OsManifestError {
    #[error("the OS manifest could not be read")]
    Unreadable,
    #[error("the OS manifest's signature does not verify")]
    Signature,
}

pub fn sign_os_manifest(manifest: &OsManifest, key: &SigningKey) -> Vec<u8> {
    let body = to_raw_value(&Body::Os(manifest.clone())).expect("OS manifest serializes");
    let signature = key.sign(body.get().as_bytes());
    serde_json::to_vec(&SignedOsManifest {
        manifest: &body,
        signature: BASE64.encode(signature.to_bytes()),
    })
    .expect("signed OS manifest serializes")
}

pub fn verify_os_manifest(
    bytes: &[u8],
    release_key: &VerifyingKey,
) -> Result<OsManifest, OsManifestError> {
    let signed: SignedOsManifest<'_> =
        serde_json::from_slice(bytes).map_err(|_| OsManifestError::Unreadable)?;
    let body = signed.manifest.get();
    if !signature_verifies(body.as_bytes(), &signed.signature, release_key) {
        return Err(OsManifestError::Signature);
    }
    let Body::Os(manifest) = serde_json::from_str(body).map_err(|_| OsManifestError::Unreadable)?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{ManifestError, verify_manifest};
    use crate::test_support::*;

    fn signed_body(body: &str) -> Vec<u8> {
        let signature = BASE64.encode(release_signing_key().sign(body.as_bytes()).to_bytes());
        format!(r#"{{"manifest":{body},"signature":"{signature}"}}"#).into_bytes()
    }

    fn body_with(change: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>)) -> String {
        let mut body = serde_json::to_value(os_manifest("0.4.0")).unwrap();
        let fields = body.as_object_mut().unwrap();
        fields.insert("kind".to_string(), "os".into());
        change(fields);
        serde_json::to_string_pretty(&body).unwrap()
    }

    fn verify(bytes: &[u8]) -> Result<OsManifest, OsManifestError> {
        verify_os_manifest(bytes, &release_signing_key().verifying_key())
    }

    #[test]
    fn a_signed_os_manifest_round_trips() {
        let manifest = os_manifest("0.4.0");

        assert_eq!(
            verify(&sign_os_manifest(&manifest, &release_signing_key())),
            Ok(manifest)
        );
    }

    #[test]
    fn the_wire_names_are_the_ones_the_image_and_the_publisher_agreed_on() {
        let served = r#"{
            "kind": "os",
            "osVersion": "0.4.0",
            "build": "9f2c",
            "boards": {
                "pi5": {
                    "bundle": { "url": "https://example.com/b", "sha256": "aa", "size": 3000000000 },
                    "image": { "url": "https://example.com/i", "sha256": "bb", "size": 2 }
                }
            },
            "minPlatformVersion": "0.2.0-canary.1",
            "withdrawn": ["0.3.0"]
        }"#;

        let manifest = verify(&signed_body(served)).unwrap();

        assert_eq!(manifest.os_version.to_string(), "0.4.0");
        assert_eq!(manifest.boards["pi5"].bundle.size, 3_000_000_000);
        assert_eq!(manifest.boards["pi5"].image.sha256, "bb");
        assert_eq!(manifest.min_platform_version.to_string(), "0.2.0-canary.1");
        assert_eq!(manifest.withdrawn, [OsVersion::parse("0.3.0").unwrap()]);
        assert_eq!(manifest.release_notes, None);
    }

    #[test]
    fn a_manifest_signed_by_another_key_is_rejected() {
        let bytes = sign_os_manifest(&os_manifest("0.4.0"), &other_signing_key());

        assert_eq!(verify(&bytes), Err(OsManifestError::Signature));
    }

    #[test]
    fn any_change_to_the_served_manifest_breaks_the_signature() {
        let served = String::from_utf8(signed_body(&body_with(|_| {}))).unwrap();
        assert!(verify(served.as_bytes()).is_ok());

        for (from, to) in [("0.4.0", "0.5.0"), (": ", ":")] {
            let changed = served.replacen(from, to, 1);
            assert_ne!(changed, served);
            assert_eq!(
                verify(changed.as_bytes()),
                Err(OsManifestError::Signature),
                "{from:?} became {to:?}"
            );
        }
    }

    #[test]
    fn a_manifest_whose_kind_is_not_os_is_rejected() {
        let missing = body_with(|fields| {
            fields.remove("kind");
        });
        let other = body_with(|fields| {
            fields.insert("kind".to_string(), "release".into());
        });

        for body in [missing, other] {
            assert_eq!(
                verify(&signed_body(&body)),
                Err(OsManifestError::Unreadable),
                "{body}"
            );
        }
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let body = body_with(|fields| {
            fields.insert("rollout".to_string(), serde_json::json!({ "percent": 10 }));
            fields["boards"]["pi5"]["delta"] = "later".into();
        });
        let served = String::from_utf8(signed_body(&body)).unwrap();
        let served = served.replacen('{', r#"{"keyId":"later","#, 1);

        assert_eq!(verify(served.as_bytes()), Ok(os_manifest("0.4.0")));
    }

    #[test]
    fn an_os_version_has_no_candidate_form() {
        assert!(OsVersion::parse("0.3.0").is_some());
        for version in ["0.3.0-canary.1", "1.3.0", "0.3", "v0.3.0", "0.03.0", ""] {
            assert_eq!(OsVersion::parse(version), None, "{version}");
        }

        let body = body_with(|fields| {
            fields.insert("osVersion".to_string(), "0.4.0-canary.1".into());
        });
        assert_eq!(
            verify(&signed_body(&body)),
            Err(OsManifestError::Unreadable)
        );
    }

    #[test]
    fn a_release_manifest_and_an_os_manifest_never_verify_as_each_other() {
        let key = release_signing_key();
        let release = signed_with(&release_manifest(pinned_services(3), false), &key);
        let os = sign_os_manifest(&os_manifest("0.4.0"), &key);
        assert!(verify_manifest(&release, &key.verifying_key()).is_ok());
        assert!(verify(&os).is_ok());

        assert_eq!(verify(&release), Err(OsManifestError::Unreadable));
        assert_eq!(
            verify_manifest(&os, &key.verifying_key()),
            Err(ManifestError::Unreadable)
        );
    }
}
