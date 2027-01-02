use std::collections::BTreeMap;
use std::io::{self, Read};

use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ReleaseChannel;
use crate::os_manifest::{
    OsBoardFiles, OsChannelManifest, OsCutManifest, OsFile, OsManifest, OsVersion, sign_os_cut,
    sign_os_manifest, verify_os_manifest,
};
use crate::os_release::OsIdentity;
use crate::version::PlatformVersion;

const FILE_SIZE_LIMIT: u64 = 2 << 30;
const SLOT_HASH_PREFIX: &str = "sha512-256:";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OsRequestKind {
    Cut,
    Urgent,
    Promote,
    Withdraw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OsInputs {
    pub action: OsRequestKind,
    pub os_version: String,
    pub min_platform_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OsCut {
    pub tag: String,
    pub commit: String,
    pub recipe_tree: String,
    pub contains_commit: bool,
    pub manifest: OsCutManifest,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OsChannels {
    pub canary: Option<OsChannelManifest>,
    pub stable: Option<OsChannelManifest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OsFacts {
    pub inputs: OsInputs,
    pub branch: String,
    pub commit: String,
    pub recipe_tree: String,
    pub dry_run: bool,
    pub issued_at: u64,
    pub cuts: Vec<OsCut>,
    pub channels: OsChannels,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OsAction {
    Build,
    Finish,
    Promote,
    Withdraw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OsChannelMove {
    pub channel: ReleaseChannel,
    pub from: Option<OsVersion>,
    pub to: OsVersion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsDecision {
    pub action: OsAction,
    pub os_version: OsVersion,
    pub commit: String,
    pub channels: Vec<OsChannelMove>,
    pub merge_back_to_canary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsBuild {
    pub identity: OsIdentity,
    pub files: OsBoardFiles,
}

#[derive(Debug, Clone)]
pub struct OsPlanRequest {
    pub facts: OsFacts,
    pub expected_version: OsVersion,
    pub expected_commit: String,
    pub builds: Vec<OsBuild>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsPlan {
    pub decision: OsDecision,
    pub release_manifest: Option<Vec<u8>>,
    pub channel_manifests: Vec<(ReleaseChannel, Vec<u8>)>,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OsPublishError {
    #[error("the commit or its image recipe is missing")]
    RecipeMissing,
    #[error(
        "a cut runs on canary, a promotion and an urgent fix on master, and a withdrawal on either"
    )]
    Branch,
    #[error(
        "a cut and an urgent fix take a minimum Platform version and no OS version; a promotion and a withdrawal take an OS version and nothing else"
    )]
    Options,
    #[error("the OS version is not an exact 0.MINOR.PATCH version")]
    VersionName,
    #[error("the minimum Platform version is not a Platform version")]
    MinPlatformVersion,
    #[error("tag {0} does not match the OS manifest and recipe it was cut from")]
    CutMismatch(String),
    #[error("OS version {0} was cut twice")]
    CutTwice(OsVersion),
    #[error("a later OS release already contains this commit")]
    StaleCommit,
    #[error("this commit is already cut as OS version {0}")]
    AlreadyCut(OsVersion),
    #[error(
        "this commit is already cut as OS version {version} with the minimum Platform version {cut}, not {asked}; run it again with {cut} to finish that cut, or cut a new commit to change the minimum"
    )]
    MinimumDiffers {
        version: OsVersion,
        cut: PlatformVersion,
        asked: PlatformVersion,
    },
    #[error("OS version {0} was never cut")]
    NeverCut(OsVersion),
    #[error("OS version {0} was an urgent fix for Stable and was never on Canary")]
    NeverOnCanary(OsVersion),
    #[error("the cut of OS version {0} never reached Canary; re-run it first")]
    CutUnfinished(OsVersion),
    #[error("OS version {0} is withdrawn")]
    Withdrawn(OsVersion),
    #[error("the image recipe on master is not the one OS version {0} was built from")]
    RecipeDiffers(OsVersion),
    #[error("OS version {version} is not newer than {offered}, which the channel already offered")]
    NotNewer {
        version: OsVersion,
        offered: OsVersion,
    },
    #[error(
        "{channel} serves no OS manifest, but OS version {version} was cut for it; if that cut was interrupted, re-run it first, and otherwise restore releases/os/{channel}.json", channel = channel.as_str()
    )]
    ChannelMissing {
        channel: ReleaseChannel,
        version: OsVersion,
    },
    #[error("the publish facts changed since the build was decided")]
    Drifted,
    #[error("the built files are missing")]
    BuildMissing,
    #[error("the hash the System slot checks the bundle with is missing or malformed")]
    SlotHash,
    #[error("a built image is not the {0} this run builds")]
    WrongBuild(OsVersion),
    #[error("{0} is 2 GiB or more, which a GitHub release does not take")]
    TooLarge(String),
    #[error("the signed OS manifest does not verify")]
    Signature,
}

enum Request {
    Cut,
    Urgent,
    Promote(OsVersion),
    Withdraw(OsVersion),
}

impl Request {
    fn parse(inputs: &OsInputs) -> Result<Self, OsPublishError> {
        let version = inputs.os_version.trim();
        let minimum = inputs.min_platform_version.trim();
        match inputs.action {
            OsRequestKind::Cut | OsRequestKind::Urgent => {
                if !version.is_empty() || minimum.is_empty() {
                    return Err(OsPublishError::Options);
                }
                min_platform_version(inputs)?;
                Ok(if inputs.action == OsRequestKind::Cut {
                    Self::Cut
                } else {
                    Self::Urgent
                })
            }
            OsRequestKind::Promote | OsRequestKind::Withdraw => {
                if version.is_empty() || !minimum.is_empty() {
                    return Err(OsPublishError::Options);
                }
                let version = OsVersion::parse(version).ok_or(OsPublishError::VersionName)?;
                Ok(if inputs.action == OsRequestKind::Promote {
                    Self::Promote(version)
                } else {
                    Self::Withdraw(version)
                })
            }
        }
    }

    fn runs_on(&self, branch: &str) -> bool {
        match self {
            Self::Cut => branch == "canary",
            Self::Urgent | Self::Promote(_) => branch == "master",
            Self::Withdraw(_) => branch == "canary" || branch == "master",
        }
    }
}

fn min_platform_version(inputs: &OsInputs) -> Result<PlatformVersion, OsPublishError> {
    PlatformVersion::parse(inputs.min_platform_version.trim())
        .ok_or(OsPublishError::MinPlatformVersion)
}

impl OsFacts {
    fn check(&self) -> Result<(), OsPublishError> {
        if self.commit.is_empty() || self.recipe_tree.is_empty() {
            return Err(OsPublishError::RecipeMissing);
        }
        let mut versions = Vec::new();
        for cut in &self.cuts {
            let version = cut.manifest.os_version;
            if cut.tag != format!("os-v{version}") || cut.recipe_tree != cut.manifest.build {
                return Err(OsPublishError::CutMismatch(cut.tag.clone()));
            }
            if versions.contains(&version) {
                return Err(OsPublishError::CutTwice(version));
            }
            versions.push(version);
        }
        Ok(())
    }

    fn cut(&self, version: OsVersion) -> Result<&OsCut, OsPublishError> {
        self.cuts
            .iter()
            .find(|cut| cut.manifest.os_version == version)
            .ok_or(OsPublishError::NeverCut(version))
    }

    fn check_channels(&self, request: &Request) -> Result<(), OsPublishError> {
        let builds = matches!(request, Request::Cut | Request::Urgent);
        for (channel, urgent) in [
            (ReleaseChannel::Canary, false),
            (ReleaseChannel::Stable, true),
        ] {
            let may_be_first = |cut: &OsCut| builds && cut.commit == self.commit;
            let earlier = self
                .cuts
                .iter()
                .find(|cut| cut.manifest.urgent == urgent && !may_be_first(cut));
            if let (Some(cut), None) = (earlier, self.channel(channel)) {
                return Err(OsPublishError::ChannelMissing {
                    channel,
                    version: cut.manifest.os_version,
                });
            }
        }
        Ok(())
    }

    fn channel(&self, channel: ReleaseChannel) -> Option<&OsChannelManifest> {
        match channel {
            ReleaseChannel::Canary => self.channels.canary.as_ref(),
            ReleaseChannel::Stable => self.channels.stable.as_ref(),
        }
    }

    fn serves(&self, channel: ReleaseChannel) -> Option<OsVersion> {
        self.channel(channel)
            .map(|manifest| manifest.offer.os_version)
    }

    fn offered(&self, channel: ReleaseChannel) -> Vec<OsVersion> {
        sorted(self.channel(channel).into_iter().flat_map(|manifest| {
            let named = manifest.offer.os_version;
            manifest.served.iter().copied().chain([named])
        }))
    }

    fn newest_offered(&self, channel: ReleaseChannel) -> Option<OsVersion> {
        self.offered(channel).pop()
    }

    fn offered_later(&self, channel: ReleaseChannel, version: OsVersion) -> Option<OsVersion> {
        if self.serves(channel) == Some(version) {
            return None;
        }
        self.newest_offered(channel)
            .filter(|offered| *offered > version)
    }

    fn withdrawn(&self) -> Vec<OsVersion> {
        let channels = [&self.channels.canary, &self.channels.stable];
        sorted(
            channels
                .into_iter()
                .flatten()
                .flat_map(|manifest| manifest.offer.withdrawn.iter().copied()),
        )
    }

    fn issue_at(&self) -> u64 {
        let channels = [&self.channels.canary, &self.channels.stable];
        let served = channels.into_iter().flatten();
        served
            .map(|manifest| manifest.offer.issued_at.saturating_add(1))
            .fold(self.issued_at, u64::max)
    }

    fn not_withdrawn(&self, version: OsVersion) -> Result<(), OsPublishError> {
        if self.withdrawn().contains(&version) {
            return Err(OsPublishError::Withdrawn(version));
        }
        Ok(())
    }

    fn next_version(&self) -> OsVersion {
        self.cuts
            .iter()
            .map(|cut| cut.manifest.os_version)
            .max()
            .map_or(OsVersion::first(), OsVersion::next_patch)
    }

    fn move_to(&self, channel: ReleaseChannel, to: OsVersion) -> OsChannelMove {
        OsChannelMove {
            channel,
            from: self.serves(channel),
            to,
        }
    }
}

fn sorted(versions: impl Iterator<Item = OsVersion>) -> Vec<OsVersion> {
    let mut versions: Vec<_> = versions.collect();
    versions.sort();
    versions.dedup();
    versions
}

pub fn decide_os(facts: &OsFacts) -> Result<OsDecision, OsPublishError> {
    let request = Request::parse(&facts.inputs)?;
    if !facts.dry_run && !request.runs_on(&facts.branch) {
        return Err(OsPublishError::Branch);
    }
    facts.check()?;
    facts.check_channels(&request)?;
    match request {
        Request::Cut => decide_build(facts, false),
        Request::Urgent => decide_build(facts, true),
        Request::Promote(version) => decide_promotion(facts, version),
        Request::Withdraw(version) => decide_withdrawal(facts, version),
    }
}

fn decide_build(facts: &OsFacts, urgent: bool) -> Result<OsDecision, OsPublishError> {
    let channel = if urgent {
        ReleaseChannel::Stable
    } else {
        ReleaseChannel::Canary
    };
    let decision = |action, version, moves| OsDecision {
        action,
        os_version: version,
        commit: facts.commit.clone(),
        channels: if moves {
            vec![facts.move_to(channel, version)]
        } else {
            Vec::new()
        },
        merge_back_to_canary: urgent,
    };
    if let Some(cut) = facts.cuts.iter().find(|cut| cut.commit == facts.commit) {
        let version = cut.manifest.os_version;
        if cut.manifest.urgent != urgent {
            return Err(OsPublishError::AlreadyCut(version));
        }
        facts.not_withdrawn(version)?;
        let asked = min_platform_version(&facts.inputs)?;
        if cut.manifest.min_platform_version != asked {
            return Err(OsPublishError::MinimumDiffers {
                version,
                cut: cut.manifest.min_platform_version,
                asked,
            });
        }
        let moves = facts.offered_later(channel, version).is_none();
        return Ok(decision(OsAction::Finish, version, moves));
    }
    let offered = facts.offered(channel);
    let on_channel =
        |cut: &OsCut| cut.manifest.urgent == urgent || offered.contains(&cut.manifest.os_version);
    if facts
        .cuts
        .iter()
        .any(|cut| cut.contains_commit && on_channel(cut))
    {
        return Err(OsPublishError::StaleCommit);
    }
    let version = facts.next_version();
    if let Some(offered) = facts
        .newest_offered(channel)
        .filter(|offered| *offered >= version)
    {
        return Err(OsPublishError::NotNewer { version, offered });
    }
    Ok(decision(OsAction::Build, version, true))
}

fn decide_promotion(facts: &OsFacts, version: OsVersion) -> Result<OsDecision, OsPublishError> {
    let cut = facts.cut(version)?;
    if cut.manifest.urgent {
        return Err(OsPublishError::NeverOnCanary(version));
    }
    facts.not_withdrawn(version)?;
    if !facts.offered(ReleaseChannel::Canary).contains(&version) {
        return Err(OsPublishError::CutUnfinished(version));
    }
    if let Some(offered) = facts.offered_later(ReleaseChannel::Stable, version) {
        return Err(OsPublishError::NotNewer { version, offered });
    }
    if facts.serves(ReleaseChannel::Stable) != Some(version) && cut.recipe_tree != facts.recipe_tree
    {
        return Err(OsPublishError::RecipeDiffers(version));
    }
    Ok(OsDecision {
        action: OsAction::Promote,
        os_version: version,
        commit: cut.commit.clone(),
        channels: vec![facts.move_to(ReleaseChannel::Stable, version)],
        merge_back_to_canary: false,
    })
}

fn decide_withdrawal(facts: &OsFacts, version: OsVersion) -> Result<OsDecision, OsPublishError> {
    let cut = facts.cut(version)?;
    let mut withdrawn = facts.withdrawn();
    withdrawn.push(version);
    let channels: Vec<_> = [ReleaseChannel::Canary, ReleaseChannel::Stable]
        .into_iter()
        .filter_map(|channel| {
            let current = facts.serves(channel)?;
            let newest = facts
                .offered(channel)
                .into_iter()
                .rfind(|offered| !withdrawn.contains(offered));
            Some(facts.move_to(channel, newest.unwrap_or(current)))
        })
        .collect();
    Ok(OsDecision {
        action: OsAction::Withdraw,
        os_version: version,
        commit: cut.commit.clone(),
        channels,
        merge_back_to_canary: false,
    })
}

pub fn plan_os_publish(
    request: &OsPlanRequest,
    key: &SigningKey,
) -> Result<OsPlan, OsPublishError> {
    let facts = &request.facts;
    let decision = decide_os(facts)?;
    if decision.os_version != request.expected_version || decision.commit != request.expected_commit
    {
        return Err(OsPublishError::Drifted);
    }
    let built = match decision.action {
        OsAction::Build => Some(built_manifest(request, &decision)?),
        OsAction::Finish | OsAction::Promote | OsAction::Withdraw => None,
    };
    let mut withdrawn = facts.withdrawn();
    if decision.action == OsAction::Withdraw {
        withdrawn = sorted(withdrawn.into_iter().chain([decision.os_version]));
    }
    let mut channel_manifests = Vec::with_capacity(decision.channels.len());
    for moved in &decision.channels {
        let source = match &built {
            Some(manifest) => manifest,
            None => &facts.cut(moved.to)?.manifest,
        };
        let OsCutManifest {
            os_version,
            build,
            boards,
            min_platform_version,
            urgent: _,
            release_notes,
        } = source.clone();
        let offered = facts.offered(moved.channel);
        let manifest = OsChannelManifest {
            offer: OsManifest {
                channel: moved.channel,
                issued_at: facts.issue_at(),
                os_version,
                build,
                boards,
                min_platform_version,
                withdrawn: withdrawn.clone(),
                release_notes,
            },
            served: sorted(offered.into_iter().chain([moved.to])),
        };
        let signed = sign_os_manifest(&manifest, key);
        verify_os_manifest(&signed, &key.verifying_key(), moved.channel)
            .map_err(|_| OsPublishError::Signature)?;
        channel_manifests.push((moved.channel, signed));
    }
    Ok(OsPlan {
        decision,
        release_manifest: built.map(|manifest| sign_os_cut(&manifest, key)),
        channel_manifests,
    })
}

fn built_manifest(
    request: &OsPlanRequest,
    decision: &OsDecision,
) -> Result<OsCutManifest, OsPublishError> {
    let facts = &request.facts;
    let mut boards = BTreeMap::new();
    for build in &request.builds {
        let identity = &build.identity;
        if identity.os_version != decision.os_version || identity.build != facts.recipe_tree {
            return Err(OsPublishError::WrongBuild(decision.os_version));
        }
        for file in [&build.files.bundle.file, &build.files.image] {
            if file.size >= FILE_SIZE_LIMIT {
                return Err(OsPublishError::TooLarge(file.url.clone()));
            }
        }
        boards.insert(identity.board.clone(), build.files.clone());
    }
    if boards.is_empty() {
        return Err(OsPublishError::BuildMissing);
    }
    Ok(OsCutManifest {
        os_version: decision.os_version,
        build: facts.recipe_tree.clone(),
        boards,
        min_platform_version: min_platform_version(&facts.inputs)?,
        urgent: facts.inputs.action == OsRequestKind::Urgent,
        release_notes: None,
    })
}

pub fn parse_slot_hash(text: &str) -> Result<String, OsPublishError> {
    let hash = text.trim();
    hash.strip_prefix(SLOT_HASH_PREFIX)
        .filter(|digits| digits.len() == 64)
        .filter(|digits| {
            digits
                .bytes()
                .all(|digit| matches!(digit, b'0'..=b'9' | b'a'..=b'f'))
        })
        .map(|_| hash.to_string())
        .ok_or(OsPublishError::SlotHash)
}

pub fn describe_file(mut file: impl Read, url: String) -> io::Result<OsFile> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1 << 20];
    let mut size = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
        size += read as u64;
    }
    let sha256 = hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(OsFile { url, sha256, size })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ReleaseChannel::{Canary, Stable};
    use crate::os_manifest::{OsBundle, verify_os_channel_manifest, verify_os_cut};
    use crate::test_support::{other_signing_key, release_signing_key};

    fn version(text: &str) -> OsVersion {
        OsVersion::parse(text).unwrap()
    }

    fn versions(texts: &[&str]) -> Vec<OsVersion> {
        texts.iter().map(|text| version(text)).collect()
    }

    fn cut(text: &str, commit: &str, recipe: &str) -> OsCut {
        let file = |name: &str| OsFile {
            url: format!("https://example.com/os-v{text}/{name}"),
            sha256: format!("{name}-of-{text}"),
            size: 7,
        };
        let files = OsBoardFiles {
            bundle: OsBundle {
                file: file("bundle"),
                slot_hash: format!("slot-hash-of-{text}"),
            },
            image: file("image"),
        };
        let manifest = OsCutManifest {
            os_version: version(text),
            build: recipe.to_string(),
            boards: [("pi5".to_string(), files)].into(),
            min_platform_version: PlatformVersion::parse("0.2.0").unwrap(),
            urgent: false,
            release_notes: Some("- Kernel fixes".to_string()),
        };
        OsCut {
            tag: format!("os-v{text}"),
            commit: commit.to_string(),
            recipe_tree: recipe.to_string(),
            contains_commit: false,
            manifest,
        }
    }

    fn urgent_cut(text: &str, commit: &str, recipe: &str) -> OsCut {
        let mut cut = cut(text, commit, recipe);
        cut.manifest.urgent = true;
        cut
    }

    fn serving(channel: ReleaseChannel, cut: &OsCut, served: &[&str]) -> Option<OsChannelManifest> {
        let cut = cut.manifest.clone();
        Some(OsChannelManifest {
            offer: OsManifest {
                channel,
                issued_at: 10,
                os_version: cut.os_version,
                build: cut.build,
                boards: cut.boards,
                min_platform_version: cut.min_platform_version,
                withdrawn: Vec::new(),
                release_notes: cut.release_notes,
            },
            served: versions(served),
        })
    }

    fn facts(action: OsRequestKind, os_version: &str, cuts: &[OsCut]) -> OsFacts {
        let builds = matches!(action, OsRequestKind::Cut | OsRequestKind::Urgent);
        let branch = if action == OsRequestKind::Cut {
            "canary"
        } else {
            "master"
        };
        OsFacts {
            inputs: OsInputs {
                action,
                os_version: os_version.to_string(),
                min_platform_version: if builds { "0.2.0" } else { "" }.to_string(),
            },
            branch: branch.to_string(),
            commit: "head".to_string(),
            recipe_tree: "recipe".to_string(),
            dry_run: false,
            issued_at: 20,
            cuts: cuts.to_vec(),
            channels: OsChannels::default(),
        }
    }

    fn build(text: &str) -> OsBuild {
        OsBuild {
            identity: OsIdentity {
                os_version: version(text),
                board: "pi5".to_string(),
                build: "recipe".to_string(),
            },
            files: cut(text, "", "").manifest.boards["pi5"].clone(),
        }
    }

    fn try_plan(facts: &OsFacts, builds: Vec<OsBuild>) -> Result<OsPlan, OsPublishError> {
        let decision = decide_os(facts)?;
        plan_os_publish(
            &OsPlanRequest {
                facts: facts.clone(),
                expected_version: decision.os_version,
                expected_commit: decision.commit,
                builds,
            },
            &release_signing_key(),
        )
    }

    fn plan(facts: &OsFacts) -> OsPlan {
        let decision = decide_os(facts).unwrap();
        try_plan(facts, vec![build(&decision.os_version.to_string())]).unwrap()
    }

    fn channel(plan: &OsPlan, channel: ReleaseChannel) -> Option<OsChannelManifest> {
        plan.channel_manifests
            .iter()
            .find(|(other, _)| *other == channel)
            .map(|(_, bytes)| {
                let key = release_signing_key().verifying_key();
                verify_os_channel_manifest(bytes, &key, channel).unwrap()
            })
    }

    fn after(mut facts: OsFacts, plan: &OsPlan) -> OsFacts {
        if let Some(manifest) = channel(plan, Canary) {
            facts.channels.canary = Some(manifest);
        }
        if let Some(manifest) = channel(plan, Stable) {
            facts.channels.stable = Some(manifest);
        }
        facts.issued_at += 1;
        facts
    }

    fn released(plan: &OsPlan) -> OsCutManifest {
        let key = release_signing_key().verifying_key();
        let signed = plan.release_manifest.as_ref().unwrap();
        verify_os_cut(signed, &key, plan.decision.os_version).unwrap()
    }

    fn contents(plan: &OsPlan) -> Vec<(ReleaseChannel, OsChannelManifest)> {
        let channels = plan.channel_manifests.iter().map(|(name, _)| {
            let mut manifest = channel(plan, *name).unwrap();
            manifest.offer.issued_at = 0;
            (*name, manifest)
        });
        channels.collect()
    }

    #[test]
    fn the_first_cut_builds_the_first_version_for_canary_only() {
        let facts = facts(OsRequestKind::Cut, "", &[]);

        let plan = plan(&facts);

        assert_eq!(plan.decision.action, OsAction::Build);
        assert_eq!(plan.decision.os_version, version("0.1.0"));
        assert_eq!(plan.decision.commit, "head");
        assert!(!plan.decision.merge_back_to_canary);
        let manifest = channel(&plan, Canary).unwrap().offer;
        assert_eq!(manifest.issued_at, 20);
        assert_eq!(manifest.os_version, version("0.1.0"));
        assert_eq!(manifest.build, "recipe");
        assert_eq!(manifest.boards["pi5"], build("0.1.0").files);
        assert_eq!(manifest.min_platform_version.to_string(), "0.2.0");
        assert_eq!(channel(&plan, Stable), None);
        assert_eq!(released(&plan).boards, manifest.boards);
    }

    #[test]
    fn a_cut_after_another_takes_the_next_patch_of_the_newest_version() {
        let cuts = [
            cut("0.1.9", "a", "old"),
            cut("0.1.10", "b", "old"),
            urgent_cut("0.1.11", "c", "old"),
        ];
        let mut facts = facts(OsRequestKind::Cut, "", &cuts);
        facts.channels.canary = serving(Canary, &cuts[1], &["0.1.9"]);
        facts.channels.stable = serving(Stable, &cuts[2], &[]);

        let plan = plan(&facts);

        assert_eq!(plan.decision.os_version, version("0.1.12"));
        assert_eq!(
            channel(&plan, Canary).unwrap().served,
            versions(&["0.1.9", "0.1.10", "0.1.12"])
        );
    }

    #[test]
    fn a_retried_cut_finishes_the_same_version_without_building() {
        let first = facts(OsRequestKind::Cut, "", &[]);
        let cut_plan = plan(&first);
        let mut tagged = cut("0.1.0", "head", "recipe");
        tagged.manifest = released(&cut_plan);
        let interrupted = facts(OsRequestKind::Cut, "", &[tagged]);

        let retry = try_plan(&interrupted, Vec::new()).unwrap();

        assert_eq!(retry.decision.action, OsAction::Finish);
        assert_eq!(retry.decision.os_version, version("0.1.0"));
        assert_eq!(retry.release_manifest, None);
        assert_eq!(retry.channel_manifests, cut_plan.channel_manifests);
        let finished = after(interrupted, &retry);
        assert_eq!(
            contents(&try_plan(&finished, Vec::new()).unwrap()),
            contents(&cut_plan)
        );
    }

    #[test]
    fn a_rerun_with_another_minimum_is_refused() {
        for (action, tagged) in [
            (OsRequestKind::Cut, cut("0.1.0", "head", "recipe")),
            (OsRequestKind::Urgent, urgent_cut("0.1.0", "head", "recipe")),
        ] {
            let mut again = facts(action, "", &[tagged]);
            assert_eq!(decide_os(&again).unwrap().action, OsAction::Finish);
            for minimum in ["0.1.0", "0.3.0"] {
                again.inputs.min_platform_version = minimum.to_string();
                assert_eq!(
                    decide_os(&again).unwrap_err().to_string(),
                    format!(
                        "this commit is already cut as OS version 0.1.0 with the minimum Platform version 0.2.0, not {minimum}; run it again with 0.2.0 to finish that cut, or cut a new commit to change the minimum"
                    )
                );
            }
        }
    }

    #[test]
    fn a_retry_does_not_move_a_channel_backwards_or_revive_a_withdrawn_version() {
        let cuts = [cut("0.1.0", "head", "recipe"), cut("0.1.1", "b", "recipe")];
        let mut behind = facts(OsRequestKind::Cut, "", &cuts);
        behind.channels.canary = serving(Canary, &cuts[1], &[]);
        assert_eq!(decide_os(&behind).unwrap().channels, []);

        let mut withdrawn = facts(OsRequestKind::Cut, "", &cuts[..1]);
        withdrawn.channels.stable = serving(Stable, &cuts[0], &[]);
        let stable = withdrawn.channels.stable.as_mut().unwrap();
        stable.offer.withdrawn = versions(&["0.1.0"]);
        assert_eq!(
            decide_os(&withdrawn),
            Err(OsPublishError::Withdrawn(version("0.1.0")))
        );
    }

    fn after_withdrawing(text: &str, action: OsRequestKind, name: &str, cuts: &[OsCut]) -> OsFacts {
        let mut before = facts(OsRequestKind::Withdraw, text, cuts);
        let bad = cuts
            .iter()
            .find(|cut| cut.manifest.os_version == version(text));
        before.channels.canary = serving(Canary, &cuts[1], &["0.1.0", "0.1.1"]);
        before.channels.stable = serving(Stable, bad.unwrap(), &["0.1.0"]);
        let withdrawal = try_plan(&before, Vec::new()).unwrap();
        assert_eq!(
            channel(&withdrawal, Stable).unwrap().offer.os_version,
            version("0.1.0")
        );
        let mut facts = facts(action, name, cuts);
        facts.channels = after(before, &withdrawal).channels;
        facts
    }

    #[test]
    fn an_old_cut_is_not_finished_below_a_withdrawn_version() {
        let cuts = [
            cut("0.1.0", "a", "recipe"),
            cut("0.1.1", "b", "recipe"),
            urgent_cut("0.1.2", "head", "recipe"),
            urgent_cut("0.1.3", "d", "recipe"),
        ];
        let mut facts = after_withdrawing("0.1.3", OsRequestKind::Urgent, "", &cuts);

        let decision = decide_os(&facts).unwrap();

        assert_eq!(decision.action, OsAction::Finish);
        assert_eq!(decision.channels, []);

        facts.channels.stable = serving(Stable, &cuts[0], &["0.1.0"]);
        let interrupted = decide_os(&facts).unwrap();
        assert_eq!(interrupted.channels[0].to, version("0.1.2"));
    }

    #[test]
    fn a_commit_that_a_withdrawn_version_contains_is_not_built_again() {
        let mut cuts = [
            cut("0.1.0", "a", "recipe"),
            cut("0.1.1", "b", "recipe"),
            cut("0.1.2", "c", "recipe"),
        ];
        cuts[2].contains_commit = true;
        let facts = after_withdrawing("0.1.2", OsRequestKind::Urgent, "", &cuts);

        assert_eq!(decide_os(&facts), Err(OsPublishError::StaleCommit));
    }

    #[test]
    fn a_promotion_below_a_withdrawn_version_is_refused() {
        let cuts = [
            cut("0.1.0", "a", "recipe"),
            cut("0.1.1", "b", "recipe"),
            urgent_cut("0.1.2", "c", "recipe"),
        ];
        let promote = |name| {
            let facts = after_withdrawing("0.1.2", OsRequestKind::Promote, name, &cuts);
            decide_os(&facts).map(|decision| decision.channels[0].to)
        };

        assert_eq!(
            promote("0.1.1"),
            Err(OsPublishError::NotNewer {
                version: version("0.1.1"),
                offered: version("0.1.2"),
            })
        );
        assert_eq!(promote("0.1.0"), Ok(version("0.1.0")));
    }

    #[test]
    fn a_rerun_behind_a_later_cut_is_refused_before_it_allocates() {
        let mut later = cut("0.1.0", "later", "recipe");
        later.contains_commit = true;
        let mut behind = facts(OsRequestKind::Cut, "", &[later.clone()]);
        behind.channels.canary = serving(Canary, &later, &[]);
        assert_eq!(decide_os(&behind), Err(OsPublishError::StaleCommit));

        let mut urgent = facts(OsRequestKind::Urgent, "", &[later.clone()]);
        urgent.channels.canary = serving(Canary, &later, &[]);
        assert_eq!(decide_os(&urgent).unwrap().os_version, version("0.1.1"));
        urgent.channels.stable = serving(Stable, &later, &[]);
        assert_eq!(decide_os(&urgent), Err(OsPublishError::StaleCommit));
    }

    #[test]
    fn promotion_publishes_the_candidates_files_unchanged_on_stable_only() {
        let cuts = [cut("0.1.0", "a", "old"), cut("0.1.1", "b", "recipe")];
        let mut facts = facts(OsRequestKind::Promote, "0.1.1", &cuts);
        facts.channels.canary = serving(Canary, &cuts[1], &["0.1.0", "0.1.1"]);
        facts.channels.stable = serving(Stable, &cuts[0], &["0.1.0"]);

        let plan = try_plan(&facts, Vec::new()).unwrap();

        assert_eq!(plan.decision.action, OsAction::Promote);
        assert_eq!(plan.decision.commit, "b");
        assert_eq!(plan.release_manifest, None);
        assert_eq!(channel(&plan, Canary), None);
        let candidate = sign_os_cut(&cuts[1].manifest, &release_signing_key());
        let entries = |signed: &[u8]| {
            let text = String::from_utf8(signed.to_vec()).unwrap();
            let start = text.find(r#""boards":"#).unwrap();
            let end = text.find(r#","minPlatformVersion""#).unwrap();
            text[start..end].to_string()
        };
        assert_eq!(entries(&plan.channel_manifests[0].1), entries(&candidate));
        let stable = channel(&plan, Stable).unwrap();
        assert_eq!(stable.offer.os_version, version("0.1.1"));
        assert_eq!(stable.offer.build, "recipe");
        assert_eq!(stable.served, versions(&["0.1.0", "0.1.1"]));

        let mut retried = after(facts, &plan);
        retried.recipe_tree = "moved-on".to_string();
        assert_eq!(
            contents(&try_plan(&retried, Vec::new()).unwrap()),
            contents(&plan)
        );
    }

    #[test]
    fn promotion_is_refused_unless_canary_ran_this_recipe_and_stable_is_older() {
        let cuts = [
            cut("0.1.0", "a", "recipe"),
            cut("0.1.1", "b", "recipe"),
            urgent_cut("0.1.2", "c", "recipe"),
            cut("0.1.3", "d", "other"),
            cut("0.1.4", "e", "recipe"),
        ];
        let refused = |name: &str, change: &dyn Fn(&mut OsFacts)| {
            let mut facts = facts(OsRequestKind::Promote, name, &cuts);
            facts.channels.canary = serving(Canary, &cuts[3], &["0.1.0", "0.1.1"]);
            facts.channels.stable = serving(Stable, &cuts[0], &[]);
            change(&mut facts);
            decide_os(&facts).map(|decision| decision.os_version)
        };
        let unchanged = |_: &mut OsFacts| {};

        assert_eq!(refused("0.1.1", &unchanged), Ok(version("0.1.1")));
        assert_eq!(
            refused("0.1.9", &unchanged),
            Err(OsPublishError::NeverCut(version("0.1.9")))
        );
        assert_eq!(
            refused("0.1.2", &unchanged),
            Err(OsPublishError::NeverOnCanary(version("0.1.2")))
        );
        assert_eq!(
            refused("0.1.3", &unchanged),
            Err(OsPublishError::RecipeDiffers(version("0.1.3")))
        );
        assert_eq!(
            refused("0.1.4", &unchanged),
            Err(OsPublishError::CutUnfinished(version("0.1.4")))
        );
        assert_eq!(
            refused("0.1.1", &|facts| {
                facts.channels.stable = serving(Stable, &cuts[2], &[]);
            }),
            Err(OsPublishError::NotNewer {
                version: version("0.1.1"),
                offered: version("0.1.2"),
            })
        );
        assert_eq!(
            refused("0.1.1", &|facts| {
                let canary = facts.channels.canary.as_mut().unwrap();
                canary.offer.withdrawn = versions(&["0.1.1"]);
            }),
            Err(OsPublishError::Withdrawn(version("0.1.1")))
        );
    }

    #[test]
    fn an_urgent_fix_moves_stable_only_and_goes_back_to_canary() {
        let cuts = [cut("0.1.0", "a", "old"), cut("0.1.1", "b", "old")];
        let mut request = facts(OsRequestKind::Urgent, "", &cuts);
        request.channels.canary = serving(Canary, &cuts[1], &["0.1.0"]);
        request.channels.stable = serving(Stable, &cuts[0], &[]);

        let urgent = plan(&request);

        assert_eq!(urgent.decision.action, OsAction::Build);
        assert_eq!(urgent.decision.os_version, version("0.1.2"));
        assert!(urgent.decision.merge_back_to_canary);
        assert_eq!(channel(&urgent, Canary), None);
        assert!(released(&urgent).urgent);

        let mut tagged = urgent_cut("0.1.2", "head", "recipe");
        tagged.manifest = released(&urgent);
        request.cuts.push(tagged);
        let retry = try_plan(&request, Vec::new()).unwrap();
        assert_eq!(retry.decision.action, OsAction::Finish);
        assert!(retry.decision.merge_back_to_canary);
        assert_eq!(retry.channel_manifests, urgent.channel_manifests);
    }

    #[test]
    fn a_commit_is_not_cut_both_for_canary_and_as_an_urgent_fix() {
        for (action, taken) in [
            (OsRequestKind::Urgent, cut("0.1.0", "head", "recipe")),
            (OsRequestKind::Cut, urgent_cut("0.1.0", "head", "recipe")),
        ] {
            assert_eq!(
                decide_os(&facts(action, "", &[taken])),
                Err(OsPublishError::AlreadyCut(version("0.1.0")))
            );
        }
    }

    #[test]
    fn a_withdrawal_reaches_both_channels_and_falls_back_to_what_each_one_served() {
        let cuts = [
            cut("0.1.0", "a", "recipe"),
            cut("0.1.1", "b", "recipe"),
            cut("0.1.2", "c", "recipe"),
        ];
        let mut request = facts(OsRequestKind::Withdraw, "0.1.2", &cuts);
        request.channels.canary = serving(Canary, &cuts[2], &["0.1.0", "0.1.1", "0.1.2"]);
        request.channels.stable = serving(Stable, &cuts[2], &["0.1.0", "0.1.2"]);

        let first = try_plan(&request, Vec::new()).unwrap();

        let moved = |channel, from, to| OsChannelMove {
            channel,
            from: Some(version(from)),
            to: version(to),
        };
        assert_eq!(first.decision.action, OsAction::Withdraw);
        assert_eq!(
            first.decision.channels,
            [
                moved(Canary, "0.1.2", "0.1.1"),
                moved(Stable, "0.1.2", "0.1.0")
            ]
        );
        for (name, falls_back_to) in [(Canary, &cuts[1]), (Stable, &cuts[0])] {
            let manifest = channel(&first, name).unwrap();
            assert_eq!(manifest.offer.withdrawn, versions(&["0.1.2"]));
            assert_eq!(manifest.offer.boards, falls_back_to.manifest.boards);
        }

        let mut second = after(request, &first);
        assert_eq!(
            contents(&try_plan(&second, Vec::new()).unwrap()),
            contents(&first)
        );
        second.inputs.os_version = "0.1.0".to_string();
        let second = try_plan(&second, Vec::new()).unwrap();
        assert_eq!(
            second.decision.channels,
            [
                moved(Canary, "0.1.1", "0.1.1"),
                moved(Stable, "0.1.0", "0.1.0")
            ]
        );
        assert_eq!(
            channel(&second, Stable).unwrap().offer.withdrawn,
            versions(&["0.1.0", "0.1.2"])
        );
    }

    #[test]
    fn a_withdrawal_needs_a_cut() {
        let cuts = [cut("0.1.0", "a", "recipe")];
        let mut facts = facts(OsRequestKind::Withdraw, "0.1.7", &cuts);
        facts.channels.canary = serving(Canary, &cuts[0], &[]);
        assert_eq!(
            decide_os(&facts),
            Err(OsPublishError::NeverCut(version("0.1.7")))
        );
    }

    #[test]
    fn a_later_publish_carries_every_withdrawn_version_of_either_channel() {
        let cuts = [cut("0.1.0", "a", "recipe"), cut("0.1.1", "b", "recipe")];
        let mut facts = facts(OsRequestKind::Promote, "0.1.1", &cuts);
        facts.channels.canary = serving(Canary, &cuts[1], &["0.1.0", "0.1.1"]);
        let canary = facts.channels.canary.as_mut().unwrap();
        canary.offer.withdrawn = versions(&["0.1.0"]);

        let plan = try_plan(&facts, Vec::new()).unwrap();

        assert_eq!(
            channel(&plan, Stable).unwrap().offer.withdrawn,
            versions(&["0.1.0"])
        );
    }

    fn missing(channel: ReleaseChannel, text: &str) -> OsPublishError {
        OsPublishError::ChannelMissing {
            channel,
            version: version(text),
        }
    }

    #[test]
    fn a_channel_that_had_an_earlier_cut_must_serve_a_manifest() {
        let cuts = [
            cut("0.1.0", "a", "recipe"),
            urgent_cut("0.1.1", "b", "recipe"),
        ];
        for (action, name) in [
            (OsRequestKind::Cut, ""),
            (OsRequestKind::Urgent, ""),
            (OsRequestKind::Promote, "0.1.0"),
            (OsRequestKind::Withdraw, "0.1.0"),
        ] {
            let mut facts = facts(action, name, &cuts);
            assert_eq!(decide_os(&facts), Err(missing(Canary, "0.1.0")));
            facts.channels.canary = serving(Canary, &cuts[0], &[]);
            assert_eq!(decide_os(&facts), Err(missing(Stable, "0.1.1")));
        }

        let first = [cut("0.1.0", "head", "recipe")];
        let mut interrupted = facts(OsRequestKind::Cut, "", &first);
        assert_eq!(decide_os(&interrupted).unwrap().action, OsAction::Finish);
        interrupted.commit = "next".to_string();
        assert_eq!(decide_os(&interrupted), Err(missing(Canary, "0.1.0")));
    }

    #[test]
    fn a_manifest_is_issued_later_than_both_channels_whatever_the_clock_says() {
        let cuts = [cut("0.1.0", "a", "recipe")];
        let mut facts = facts(OsRequestKind::Cut, "", &cuts);
        facts.channels.canary = serving(Canary, &cuts[0], &[]);
        facts.channels.stable = serving(Stable, &cuts[0], &[]);
        facts.channels.stable.as_mut().unwrap().offer.issued_at = 30;
        for (clock, issued_at) in [(5, 31), (30, 31), (31, 31), (32, 32)] {
            facts.issued_at = clock;
            let manifest = channel(&plan(&facts), Canary).unwrap();
            assert_eq!(manifest.offer.issued_at, issued_at, "{clock}");
        }
    }

    #[test]
    fn a_file_of_two_gibibytes_or_more_is_refused() {
        let facts = facts(OsRequestKind::Cut, "", &[]);
        for (size, taken) in [((2 << 30) - 1, true), (2 << 30, false)] {
            let mut image = build("0.1.0");
            image.files.image.size = size;
            let mut bundle = build("0.1.0");
            bundle.files.bundle.file.size = size;
            for build in [image, bundle] {
                match try_plan(&facts, vec![build]) {
                    Ok(_) => assert!(taken, "{size}"),
                    Err(error) => {
                        assert!(!taken, "{size}");
                        assert!(matches!(error, OsPublishError::TooLarge(_)));
                    }
                }
            }
        }
    }

    #[test]
    fn a_build_of_another_version_or_recipe_is_refused() {
        let facts = facts(OsRequestKind::Cut, "", &[]);
        let mut other_recipe = build("0.1.0");
        other_recipe.identity.build = "other".to_string();
        for build in [build("0.1.1"), other_recipe] {
            assert_eq!(
                try_plan(&facts, vec![build]),
                Err(OsPublishError::WrongBuild(version("0.1.0")))
            );
        }
        assert_eq!(
            try_plan(&facts, Vec::new()),
            Err(OsPublishError::BuildMissing)
        );
    }

    #[test]
    fn a_plan_that_differs_from_the_decision_is_refused() {
        let request = OsPlanRequest {
            facts: facts(OsRequestKind::Cut, "", &[]),
            expected_version: version("0.1.1"),
            expected_commit: "head".to_string(),
            builds: vec![build("0.1.0")],
        };
        assert_eq!(
            plan_os_publish(&request, &other_signing_key()),
            Err(OsPublishError::Drifted)
        );
    }

    #[test]
    fn only_a_dry_run_may_use_another_branch() {
        for (action, name, allowed) in [
            (OsRequestKind::Cut, "", &["canary"][..]),
            (OsRequestKind::Urgent, "", &["master"]),
            (OsRequestKind::Promote, "0.1.0", &["master"]),
            (OsRequestKind::Withdraw, "0.1.0", &["canary", "master"]),
        ] {
            for branch in ["canary", "master", "feature/x", ""] {
                let mut facts = facts(action, name, &[]);
                facts.branch = branch.to_string();
                let refused = |facts: &OsFacts| decide_os(facts) == Err(OsPublishError::Branch);
                assert_eq!(refused(&facts), !allowed.contains(&branch), "{branch}");
                facts.dry_run = true;
                assert!(!refused(&facts));
            }
        }
    }

    #[test]
    fn inputs_of_another_action_or_of_the_wrong_form_are_refused() {
        for (action, os_version, minimum, error) in [
            (OsRequestKind::Cut, "", "", OsPublishError::Options),
            (
                OsRequestKind::Cut,
                "0.1.0",
                "0.2.0",
                OsPublishError::Options,
            ),
            (
                OsRequestKind::Urgent,
                "",
                "new",
                OsPublishError::MinPlatformVersion,
            ),
            (OsRequestKind::Promote, "", "", OsPublishError::Options),
            (
                OsRequestKind::Promote,
                "0.1.0",
                "0.2.0",
                OsPublishError::Options,
            ),
            (
                OsRequestKind::Promote,
                "0.1.0-canary.1",
                "",
                OsPublishError::VersionName,
            ),
            (
                OsRequestKind::Withdraw,
                "os-v0.1.0",
                "",
                OsPublishError::VersionName,
            ),
        ] {
            let mut facts = facts(action, os_version, &[]);
            facts.inputs.min_platform_version = minimum.to_string();
            assert_eq!(decide_os(&facts), Err(error));
        }
    }

    #[test]
    fn facts_that_do_not_agree_are_refused() {
        let mut missing = facts(OsRequestKind::Cut, "", &[]);
        missing.recipe_tree = String::new();
        assert_eq!(decide_os(&missing), Err(OsPublishError::RecipeMissing));

        let mut renamed = cut("0.1.0", "a", "recipe");
        renamed.tag = "os-v0.1.1".to_string();
        let mut rebuilt = cut("0.1.0", "a", "recipe");
        rebuilt.recipe_tree = "other".to_string();
        for cut in [renamed, rebuilt] {
            let tag = cut.tag.clone();
            assert_eq!(
                decide_os(&facts(OsRequestKind::Cut, "", &[cut])),
                Err(OsPublishError::CutMismatch(tag))
            );
        }
        let twice = [cut("0.1.0", "a", "recipe"), cut("0.1.0", "b", "recipe")];
        assert_eq!(
            decide_os(&facts(OsRequestKind::Cut, "", &twice)),
            Err(OsPublishError::CutTwice(version("0.1.0")))
        );
    }

    #[test]
    fn only_the_slot_hash_the_image_build_writes_is_taken() {
        let hash = format!("sha512-256:{}", "0a".repeat(32));
        assert_eq!(parse_slot_hash(&format!("{hash}\n")), Ok(hash.clone()));

        let sha256 = "0a".repeat(32);
        let shorter = hash[..hash.len() - 1].to_string();
        let uppercase = hash.to_uppercase();
        let two = format!("{hash}\n{hash}");
        for text in ["", "\n", "sha512-256:", &sha256, &shorter, &uppercase, &two] {
            assert_eq!(
                parse_slot_hash(text),
                Err(OsPublishError::SlotHash),
                "{text:?}"
            );
        }
    }

    #[test]
    fn a_described_file_has_its_hash_and_size() {
        let file = describe_file(&b"abc"[..], "https://example.com/abc".to_string()).unwrap();

        assert_eq!(file.size, 3);
        assert_eq!(
            file.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
