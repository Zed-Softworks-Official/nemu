use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct PlatformVersion {
    pub(crate) minor: u64,
    pub(crate) patch: u64,
    stage: Stage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Stage {
    Candidate(u64),
    Plain,
}

impl PlatformVersion {
    pub fn parse(version: &str) -> Option<Self> {
        let (core, stage) = match version.split_once('-') {
            None => (version, Stage::Plain),
            Some((core, suffix)) => {
                let n = number(suffix.strip_prefix("canary.")?).filter(|n| *n > 0)?;
                (core, Stage::Candidate(n))
            }
        };
        let (minor, patch) = core.strip_prefix("0.")?.split_once('.')?;
        Some(Self {
            minor: number(minor)?,
            patch: number(patch)?,
            stage,
        })
    }

    pub(crate) fn plain(minor: u64, patch: u64) -> Self {
        Self {
            minor,
            patch,
            stage: Stage::Plain,
        }
    }

    pub(crate) fn candidate(self, n: u64) -> Self {
        Self {
            stage: Stage::Candidate(n),
            ..self
        }
    }

    pub(crate) fn target(self) -> Self {
        Self::plain(self.minor, self.patch)
    }

    pub(crate) fn next_patch(self) -> Self {
        Self::plain(self.minor, self.patch + 1)
    }

    pub(crate) fn next_minor(self) -> Self {
        Self::plain(self.minor + 1, 0)
    }

    pub(crate) fn candidate_number(&self) -> Option<u64> {
        match self.stage {
            Stage::Candidate(n) => Some(n),
            Stage::Plain => None,
        }
    }

    pub(crate) fn is_candidate(&self) -> bool {
        matches!(self.stage, Stage::Candidate(_))
    }
}

impl fmt::Display for PlatformVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "0.{}.{}", self.minor, self.patch)?;
        match self.candidate_number() {
            Some(n) => write!(f, "-canary.{n}"),
            None => Ok(()),
        }
    }
}

impl TryFrom<String> for PlatformVersion {
    type Error = String;

    fn try_from(version: String) -> Result<Self, String> {
        Self::parse(&version).ok_or_else(|| format!("{version} is not a Platform version"))
    }
}

impl From<PlatformVersion> for String {
    fn from(version: PlatformVersion) -> Self {
        version.to_string()
    }
}

fn number(text: &str) -> Option<u64> {
    let digits = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits || (text.len() > 1 && text.starts_with('0')) {
        return None;
    }
    text.parse().ok()
}
