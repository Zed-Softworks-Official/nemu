use ed25519_dalek::{SigningKey, VerifyingKey};

use crate::ReleaseChannel::{self, Canary, Stable};
use crate::os_manifest::{OsChannelManifest, OsManifest, OsVersion, sign_os_manifest};
use crate::os_publish::OsBuild;
use crate::version::PlatformVersion;
use crate::{ManifestError, ReleaseManifest, sign_manifest, verify_manifest};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TestSourceError {
    #[error("the private test source needs a throwaway key, not the release key")]
    RealKey,
    #[error("the channel's Release manifest was refused: {0}")]
    Release(ManifestError),
}

fn refuse_the_real_key(
    release_key: &VerifyingKey,
    throwaway: &SigningKey,
) -> Result<(), TestSourceError> {
    if throwaway.verifying_key() == *release_key {
        return Err(TestSourceError::RealKey);
    }
    Ok(())
}

pub fn test_os_manifests(
    build: &OsBuild,
    withdrawn: &[OsVersion],
    issued_at: u64,
    release_key: &VerifyingKey,
    throwaway: &SigningKey,
) -> Result<[(ReleaseChannel, Vec<u8>); 2], TestSourceError> {
    refuse_the_real_key(release_key, throwaway)?;
    let identity = &build.identity;
    Ok([Canary, Stable].map(|channel| {
        let manifest = OsChannelManifest {
            offer: OsManifest {
                channel,
                issued_at,
                os_version: identity.os_version,
                build: identity.build.clone(),
                boards: [(identity.board.clone(), build.files.clone())].into(),
                min_platform_version: PlatformVersion::plain(0, 0),
                withdrawn: withdrawn.to_vec(),
                release_notes: None,
            },
            served: Vec::new(),
        };
        (channel, sign_os_manifest(&manifest, throwaway))
    }))
}

pub fn test_release_manifest(
    live: &[u8],
    release_key: &VerifyingKey,
    throwaway: &SigningKey,
) -> Result<Vec<u8>, TestSourceError> {
    refuse_the_real_key(release_key, throwaway)?;
    let manifest = verify_manifest(live, release_key).map_err(TestSourceError::Release)?;
    let kept_on_the_throwaway_key = ReleaseManifest {
        next_pin: None,
        ..manifest
    };
    Ok(sign_manifest(&kept_on_the_throwaway_key, throwaway))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os_manifest::{OsManifestError, verify_os_manifest};
    use crate::os_release::OsIdentity;
    use crate::test_support::*;

    fn build() -> OsBuild {
        OsBuild {
            identity: OsIdentity {
                os_version: OsVersion::parse("0.4.0").unwrap(),
                board: "pi5".to_string(),
                build: "local".to_string(),
            },
            files: os_manifest("0.4.0").boards["pi5"].clone(),
        }
    }

    #[test]
    fn both_manifests_verify_with_the_throwaway_key_and_not_with_the_real_one() {
        let real = release_signing_key();
        let throwaway = other_signing_key();
        let mut release = release_manifest(pinned_services(3), false);
        release.next_pin = Some(encoded_pin(&next_signing_key()));
        let withdrawn = vec![OsVersion::parse("0.4.0").unwrap()];

        let os =
            test_os_manifests(&build(), &withdrawn, 1, &real.verifying_key(), &throwaway).unwrap();
        let resigned = test_release_manifest(
            &signed_with(&release, &real),
            &real.verifying_key(),
            &throwaway,
        )
        .unwrap();

        for (channel, os) in os {
            let offered = verify_os_manifest(&os, &throwaway.verifying_key(), channel).unwrap();
            assert_eq!(offered.boards["pi5"], build().files);
            assert_eq!(offered.withdrawn, withdrawn);
            assert_eq!(
                verify_os_manifest(&os, &real.verifying_key(), channel),
                Err(OsManifestError::Signature)
            );
        }
        release.next_pin = None;
        assert_eq!(
            verify_manifest(&resigned, &throwaway.verifying_key()),
            Ok(release)
        );
        assert_eq!(
            verify_manifest(&resigned, &real.verifying_key()),
            Err(ManifestError::Signature)
        );
    }

    #[test]
    fn the_real_key_and_a_release_it_did_not_sign_are_refused() {
        let real = release_signing_key();
        let release = signed_with(&release_manifest(pinned_services(3), false), &real);

        assert_eq!(
            test_os_manifests(&build(), &[], 1, &real.verifying_key(), &real),
            Err(TestSourceError::RealKey)
        );
        assert_eq!(
            test_release_manifest(&release, &real.verifying_key(), &real),
            Err(TestSourceError::RealKey)
        );
        assert_eq!(
            test_release_manifest(
                &release,
                &next_signing_key().verifying_key(),
                &other_signing_key()
            ),
            Err(TestSourceError::Release(ManifestError::Signature))
        );
    }
}
