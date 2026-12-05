//! Forwarding Release operations to the host Updater (ADR-0033). The
//! [`UpdaterControl`] trait is how the domain reaches it; `nemu` (core)
//! implements it over the Updater's Unix socket.

use serde::{Deserialize, Serialize};

use crate::audit;
use crate::pairing::members::{MembershipRole, active_role};

/// The Release the Home could install now, from the signed channel manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableRelease {
    pub platform_version: String,
    /// `None` when the Release was published without notes.
    #[serde(default)]
    pub release_notes: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseStatus {
    pub platform_version: String,
    pub channel: String,
    pub newer_release_available: bool,
    /// `None` when there is no newer Release, or when the Updater predates
    /// this field.
    pub available_release: Option<AvailableRelease>,
    pub maintenance_mode: bool,
    pub rollback_snapshot_available: bool,
    pub rollback_stuck: bool,
    /// The Update running now. `None` when none runs, or when the Updater
    /// predates Update records (ADR-0043).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<Update>,
    /// How the last Update ended, until the next one starts. `None` when no
    /// Update has ended, or when the Updater predates Update results.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_update_result: Option<UpdateResult>,
    /// The Canary Convex site URL the Home's verified Canary manifest names
    /// (ADR-0045). For Core's cloud registrations only; never sent to a
    /// dashboard. `None` on Stable, or when the Updater predates it.
    #[serde(skip)]
    pub canary_convex_site_url: Option<String>,
}

impl ReleaseStatus {
    fn without_owner_details(mut self) -> Self {
        if let Some(update) = &mut self.update {
            update.target_platform_version = None;
            update.previous_platform_version = None;
            update.reason = None;
        }
        self.last_update_result = self.last_update_result.map(|result| match result {
            UpdateResult::Installed { .. } => UpdateResult::Installed {
                platform_version: None,
            },
            UpdateResult::RolledBack { .. } => UpdateResult::RolledBack { reason: None },
            UpdateResult::RollbackStuck => UpdateResult::RollbackStuck,
        });
        self
    }

    fn update_running(&self) -> bool {
        self.maintenance_mode || self.update.is_some()
    }
}

/// Release status the Updater knows without the channel manifest: no
/// newer Release, which only the manifest can tell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalReleaseStatus {
    pub platform_version: String,
    pub channel: String,
    pub maintenance_mode: bool,
    pub rollback_snapshot_available: bool,
    pub rollback_stuck: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<Update>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_update_result: Option<UpdateResult>,
}

impl From<ReleaseStatus> for LocalReleaseStatus {
    fn from(status: ReleaseStatus) -> Self {
        Self {
            platform_version: status.platform_version,
            channel: status.channel,
            maintenance_mode: status.maintenance_mode,
            rollback_snapshot_available: status.rollback_snapshot_available,
            rollback_stuck: status.rollback_stuck,
            update: status.update,
            last_update_result: status.last_update_result,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateKind {
    Install,
    Rollback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStep {
    Preparing,
    Installing,
    CheckingHealth,
    RollingBack,
}

/// Progress through one step, in that step's unit: bytes, services, or
/// seconds of the health gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepProgress {
    pub done: u64,
    pub total: u64,
}

/// Why the Home went back to its previous Release. Owner-only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RollbackReason {
    HealthCheckFailed,
    RecreateFailed,
    SnapshotFailed,
    CommitFailed,
    OwnerRequested,
}

/// The Update the Updater is running. Platform versions and the reason are
/// Owner-only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub kind: UpdateKind,
    pub steps: Vec<UpdateStep>,
    pub step: UpdateStep,
    pub step_progress: StepProgress,
    pub stuck: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_platform_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_platform_version: Option<String>,
    #[serde(
        default,
        deserialize_with = "unknown_as_none",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason: Option<RollbackReason>,
}

/// How the last Update ended. The version and reason are Owner-only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum UpdateResult {
    #[serde(rename_all = "camelCase")]
    Installed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        platform_version: Option<String>,
    },
    RolledBack {
        #[serde(
            default,
            deserialize_with = "unknown_as_none",
            skip_serializing_if = "Option::is_none"
        )]
        reason: Option<RollbackReason>,
    },
    RollbackStuck,
}

fn unknown_as_none<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// A Release channel the Updater can follow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseChannel {
    Stable,
    Canary,
}

impl ReleaseChannel {
    pub fn parse(channel: &str) -> Option<Self> {
        match channel {
            "stable" => Some(Self::Stable),
            "canary" => Some(Self::Canary),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Canary => "canary",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ForwardError {
    Refused,
    /// The channel no longer serves the Release the Owner confirmed.
    ReleaseChanged,
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchChannelOutcome {
    pub channel: String,
    pub installed: bool,
}

/// The Updater's answer to a browser's Updater link offer (ADR-0044),
/// which Core signs before the browser sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdaterLinkAnswer {
    /// The answer SDP.
    pub answer: String,
    /// The answer's `a=fingerprint` value.
    pub fingerprint: String,
}

/// Whether the host's NTP has synchronized the clock, as the Updater reads
/// it (ADR-0048).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClockSync {
    Synchronized,
    NotSynchronized,
    /// The host would not say, the Updater predates the request, or it
    /// can't be reached.
    Unknown,
}

pub trait UpdaterControl: Send + Sync {
    fn status(&self) -> Result<ReleaseStatus, String>;
    /// [`Self::status`] for the System status, which waits only briefly.
    fn status_check(&self) -> Result<ReleaseStatus, String> {
        self.status()
    }
    /// Installs the newer Release. With `platform_version`, the Updater refuses
    /// any other one.
    fn install(&self, platform_version: Option<&str>) -> Result<(), String>;
    fn rollback(&self) -> Result<(), String>;
    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String>;
    fn maintenance_mode(&self) -> bool;
    /// Passes a browser's Updater link offer for Access Client `client` to the
    /// Updater, which answers it.
    fn open_link(&self, client: &str, offer: &str) -> Result<UpdaterLinkAnswer, String>;
    /// The Canary Convex site URL `channel`'s verified manifest names, read
    /// without switching. `Ok(None)` when it names none, or the Updater
    /// predates the request.
    fn canary_convex_site_url(&self, channel: ReleaseChannel) -> Result<Option<String>, String> {
        let _ = channel;
        Ok(None)
    }
    /// The host clock's NTP synchronization. It only reads. An Updater that
    /// can't say answers [`ClockSync::Unknown`].
    fn clock_sync(&self) -> ClockSync {
        ClockSync::Unknown
    }
}

/// What every operation answers when the Updater's socket is missing.
pub const UPDATER_UNAVAILABLE: &str =
    "The Updater is not running on this Home. Re-run the installer to install it.";

/// Forwards a status read to the Updater for any active Owner or Member.
/// Installing, rolling back and switching channel stay Owner-only.
/// An inactive Membership is refused. A status read is not an audited update.
pub(crate) fn forward_release_status(
    role: &str,
    member_status: &str,
    updater: &dyn UpdaterControl,
) -> Result<ReleaseStatus, ForwardError> {
    let role = active_role(role, member_status).map_err(|_| ForwardError::Refused)?;
    let local = updater.status_check().map_err(ForwardError::Unavailable)?;
    let status = if local.update_running() {
        local
    } else {
        updater.status().map_err(ForwardError::Unavailable)?
    };
    Ok(match role {
        MembershipRole::Owner => status,
        MembershipRole::Member => status.without_owner_details(),
    })
}

/// Forwards a local status read, which skips the channel manifest, for any
/// active Owner or Member. The caller answers it as a [`LocalReleaseStatus`].
pub(crate) fn forward_local_release_status(
    role: &str,
    member_status: &str,
    updater: &dyn UpdaterControl,
) -> Result<ReleaseStatus, ForwardError> {
    let role = active_role(role, member_status).map_err(|_| ForwardError::Refused)?;
    let local = updater.status_check().map_err(ForwardError::Unavailable)?;
    Ok(match role {
        MembershipRole::Owner => local,
        MembershipRole::Member => local.without_owner_details(),
    })
}

/// Refuses an install when the channel no longer serves `confirmed`. This also
/// covers an Updater that ignores the version it is sent. Clients that predate
/// confirming a version send none.
pub(crate) fn check_confirmed_release(
    role: &str,
    member_status: &str,
    confirmed: Option<&str>,
    updater: &dyn UpdaterControl,
) -> Result<(), ForwardError> {
    audit::authorize_read(role, member_status).map_err(|_| ForwardError::Refused)?;
    let Some(confirmed) = confirmed else {
        return Ok(());
    };
    let status = updater.status().map_err(ForwardError::Unavailable)?;
    match status.available_release {
        Some(available) if available.platform_version == confirmed => Ok(()),
        _ => Err(ForwardError::ReleaseChanged),
    }
}

/// Forwards an install to the Updater for an active Owner. A Member is refused.
pub(crate) fn forward_install(
    role: &str,
    member_status: &str,
    confirmed: Option<&str>,
    updater: &dyn UpdaterControl,
) -> Result<(), ForwardError> {
    audit::authorize_read(role, member_status).map_err(|_| ForwardError::Refused)?;
    updater
        .install(confirmed)
        .map_err(ForwardError::Unavailable)
}

/// Forwards a rollback to the Updater for an active Owner. A Member is refused.
pub(crate) fn forward_rollback(
    role: &str,
    member_status: &str,
    updater: &dyn UpdaterControl,
) -> Result<(), ForwardError> {
    audit::authorize_read(role, member_status).map_err(|_| ForwardError::Refused)?;
    updater.rollback().map_err(ForwardError::Unavailable)
}

/// Forwards a channel change to the Updater for an active Owner.
/// A Member is refused. The caller records the Audit entry.
pub(crate) fn forward_switch_channel(
    role: &str,
    member_status: &str,
    channel: &str,
    updater: &dyn UpdaterControl,
) -> Result<SwitchChannelOutcome, ForwardError> {
    audit::authorize_read(role, member_status).map_err(|_| ForwardError::Refused)?;
    updater
        .switch_channel(channel)
        .map_err(ForwardError::Unavailable)
}

/// The Audit record for an Owner channel change. The kind is the existing update kind.
pub(crate) fn switch_channel_audit(
    actor_user_id: Option<String>,
    channel: &str,
) -> audit::AuditWrite {
    audit::AuditWrite {
        kind: audit::AuditKind::Update,
        actor_user_id,
        summary: format!("switched Release channel to {channel}"),
        detail: serde_json::json!({
            "action": "switchChannel",
            "channel": channel,
        }),
    }
}

/// The Audit record for an Owner install. The kind is the existing update kind.
pub(crate) fn install_audit(
    actor_user_id: Option<String>,
    confirmed: Option<&str>,
) -> audit::AuditWrite {
    audit::AuditWrite {
        kind: audit::AuditKind::Update,
        actor_user_id,
        summary: "started install of the current Release".to_string(),
        detail: match confirmed {
            Some(version) => {
                serde_json::json!({ "action": "install", "platformVersion": version })
            }
            None => serde_json::json!({ "action": "install" }),
        },
    }
}

/// The Audit record for an Owner rollback. The kind is the existing update kind.
pub(crate) fn rollback_audit(actor_user_id: Option<String>) -> audit::AuditWrite {
    audit::AuditWrite {
        kind: audit::AuditKind::Update,
        actor_user_id,
        summary: "started rollback of the last Release".to_string(),
        detail: serde_json::json!({ "action": "rollback" }),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::{
        AvailableRelease, ForwardError, ReleaseStatus, RollbackReason, StepProgress,
        SwitchChannelOutcome, Update, UpdateKind, UpdateResult, UpdateStep, UpdaterControl,
        check_confirmed_release, forward_install, forward_release_status, forward_rollback,
        forward_switch_channel, install_audit, rollback_audit, switch_channel_audit,
    };

    struct FakeUpdater {
        status: ReleaseStatus,
        calls: AtomicU32,
        local_calls: AtomicU32,
        installs: AtomicU32,
        rollbacks: AtomicU32,
        switches: Mutex<Vec<String>>,
    }

    impl UpdaterControl for FakeUpdater {
        fn status(&self) -> Result<ReleaseStatus, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.status.clone())
        }

        fn status_check(&self) -> Result<ReleaseStatus, String> {
            self.local_calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.status.clone())
        }

        fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
            self.installs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn rollback(&self) -> Result<(), String> {
            self.rollbacks.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
            self.switches
                .lock()
                .expect("switches")
                .push(channel.to_string());
            Ok(SwitchChannelOutcome {
                channel: channel.to_string(),
                installed: false,
            })
        }

        fn maintenance_mode(&self) -> bool {
            self.status.maintenance_mode
        }

        fn open_link(
            &self,
            _client: &str,
            _offer: &str,
        ) -> Result<super::UpdaterLinkAnswer, String> {
            Err("not under test".to_string())
        }
    }

    impl FakeUpdater {
        fn new(status: ReleaseStatus) -> Self {
            Self {
                status,
                calls: AtomicU32::new(0),
                local_calls: AtomicU32::new(0),
                installs: AtomicU32::new(0),
                rollbacks: AtomicU32::new(0),
                switches: Mutex::new(Vec::new()),
            }
        }
    }

    #[test]
    fn release_status_is_forwarded_to_owners_and_members_and_refused_when_inactive() {
        let updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.2".to_string(),
            channel: "stable".to_string(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });

        let forwarded = forward_release_status("owner", "active", &updater).expect("owner");
        assert_eq!(forwarded.platform_version, "0.4.2");
        assert_eq!(forwarded.channel, "stable");
        assert!(!forwarded.newer_release_available);
        assert_eq!(updater.calls.load(Ordering::SeqCst), 1);

        let member = forward_release_status("member", "active", &updater).expect("member");
        assert_eq!(member, forwarded);
        assert_eq!(updater.calls.load(Ordering::SeqCst), 2);

        let pending = forward_release_status("owner", "pending", &updater);
        assert_eq!(pending, Err(ForwardError::Refused));
        let pending_member = forward_release_status("member", "pending", &updater);
        assert_eq!(pending_member, Err(ForwardError::Refused));
        assert_eq!(updater.calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn owners_and_members_both_see_a_newer_release() {
        let updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.9".to_string(),
            channel: "stable".to_string(),
            newer_release_available: true,
            available_release: Some(AvailableRelease {
                platform_version: "0.4.10".to_string(),
                release_notes: Some("- Faster pairing".to_string()),
            }),
            maintenance_mode: false,
            rollback_snapshot_available: true,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });

        for role in ["owner", "member"] {
            let forwarded = forward_release_status(role, "active", &updater).expect(role);
            assert_eq!(forwarded.platform_version, "0.4.9");
            assert_eq!(forwarded.channel, "stable");
            assert!(forwarded.newer_release_available);
            let body = serde_json::to_value(&forwarded).expect("json");
            assert_eq!(body["availableRelease"]["platformVersion"], "0.4.10");
            assert_eq!(body["availableRelease"]["releaseNotes"], "- Faster pairing");
            assert!(!forwarded.maintenance_mode);
            assert!(forwarded.rollback_snapshot_available);
            assert!(!forwarded.rollback_stuck);
        }
        assert_eq!(updater.calls.load(Ordering::SeqCst), 2);
    }

    fn updating(update: Update, last_update_result: Option<UpdateResult>) -> FakeUpdater {
        FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.9".to_string(),
            channel: "stable".to_string(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: true,
            rollback_snapshot_available: true,
            rollback_stuck: update.stuck,
            update: Some(update),
            last_update_result,
            canary_convex_site_url: None,
        })
    }

    fn rollback_after_failed_health_check() -> Update {
        Update {
            kind: UpdateKind::Rollback,
            steps: vec![UpdateStep::RollingBack, UpdateStep::CheckingHealth],
            step: UpdateStep::RollingBack,
            step_progress: StepProgress {
                done: 40,
                total: 100,
            },
            stuck: false,
            target_platform_version: Some("0.4.9".to_string()),
            previous_platform_version: Some("0.4.10".to_string()),
            reason: Some(RollbackReason::HealthCheckFailed),
        }
    }

    #[test]
    fn owners_see_the_update_with_its_versions_and_reason() {
        let updater = updating(
            rollback_after_failed_health_check(),
            Some(UpdateResult::RolledBack {
                reason: Some(RollbackReason::RecreateFailed),
            }),
        );

        let owner = forward_release_status("owner", "active", &updater).expect("owner");
        let body = serde_json::to_value(&owner).expect("json");

        assert_eq!(
            body["update"],
            serde_json::json!({
                "kind": "rollback",
                "steps": ["rollingBack", "checkingHealth"],
                "step": "rollingBack",
                "stepProgress": { "done": 40, "total": 100 },
                "stuck": false,
                "targetPlatformVersion": "0.4.9",
                "previousPlatformVersion": "0.4.10",
                "reason": "healthCheckFailed",
            })
        );
        assert_eq!(
            body["lastUpdateResult"],
            serde_json::json!({ "outcome": "rolledBack", "reason": "recreateFailed" })
        );
    }

    #[test]
    fn members_see_the_same_update_without_versions_or_reason() {
        let updater = updating(
            rollback_after_failed_health_check(),
            Some(UpdateResult::RolledBack {
                reason: Some(RollbackReason::SnapshotFailed),
            }),
        );

        let member = forward_release_status("member", "active", &updater).expect("member");
        let body = serde_json::to_value(&member).expect("json");

        assert_eq!(
            body["update"],
            serde_json::json!({
                "kind": "rollback",
                "steps": ["rollingBack", "checkingHealth"],
                "step": "rollingBack",
                "stepProgress": { "done": 40, "total": 100 },
                "stuck": false,
            })
        );
        assert_eq!(
            body["lastUpdateResult"],
            serde_json::json!({ "outcome": "rolledBack" })
        );
    }

    #[test]
    fn members_see_that_an_install_ended_but_not_its_version() {
        let mut updater = updating(rollback_after_failed_health_check(), None);
        updater.status.update = None;
        updater.status.maintenance_mode = false;
        updater.status.last_update_result = Some(UpdateResult::Installed {
            platform_version: Some("0.4.10".to_string()),
        });

        let owner = forward_release_status("owner", "active", &updater).expect("owner");
        let member = forward_release_status("member", "active", &updater).expect("member");

        assert_eq!(
            serde_json::to_value(&owner).expect("json")["lastUpdateResult"],
            serde_json::json!({ "outcome": "installed", "platformVersion": "0.4.10" })
        );
        assert_eq!(
            serde_json::to_value(&member).expect("json")["lastUpdateResult"],
            serde_json::json!({ "outcome": "installed" })
        );
    }

    #[test]
    fn a_status_read_during_an_update_does_not_fetch_the_channel_manifest() {
        let updater = updating(rollback_after_failed_health_check(), None);

        for role in ["owner", "member"] {
            forward_release_status(role, "active", &updater).expect(role);
        }

        assert_eq!(updater.local_calls.load(Ordering::SeqCst), 2);
        assert_eq!(updater.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_status_without_update_fields_reports_neither() {
        let mut updater = updating(rollback_after_failed_health_check(), None);
        updater.status.update = None;
        updater.status.maintenance_mode = false;

        let owner = forward_release_status("owner", "active", &updater).expect("owner");
        let body = serde_json::to_value(&owner).expect("json");

        assert!(body.get("update").is_none());
        assert!(body.get("lastUpdateResult").is_none());
        assert_eq!(updater.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn an_owner_install_is_forwarded_and_audited_and_a_member_is_refused() {
        let updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.10".to_string(),
            channel: "stable".to_string(),
            newer_release_available: true,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });

        let member = forward_install("member", "active", None, &updater);
        assert_eq!(member, Err(ForwardError::Refused));
        assert_eq!(updater.installs.load(Ordering::SeqCst), 0);

        let pending = forward_install("owner", "pending", None, &updater);
        assert_eq!(pending, Err(ForwardError::Refused));
        assert_eq!(updater.installs.load(Ordering::SeqCst), 0);

        forward_install("owner", "active", None, &updater).expect("owner install");
        assert_eq!(updater.installs.load(Ordering::SeqCst), 1);

        let audit = install_audit(Some("owner-1".to_string()), Some("0.4.10"));
        assert_eq!(audit.detail["platformVersion"], "0.4.10");
        assert_eq!(audit.kind, crate::audit::AuditKind::Update);
        assert_eq!(audit.detail["action"], "install");
        assert_eq!(audit.actor_user_id.as_deref(), Some("owner-1"));
    }

    #[test]
    fn an_install_is_refused_when_the_channel_serves_another_release() {
        let mut updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.9".to_string(),
            channel: "stable".to_string(),
            newer_release_available: true,
            available_release: Some(AvailableRelease {
                platform_version: "0.4.10".to_string(),
                release_notes: None,
            }),
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });
        let check = |confirmed, updater: &FakeUpdater| {
            check_confirmed_release("owner", "active", confirmed, updater)
        };

        assert_eq!(check(Some("0.4.10"), &updater), Ok(()));
        assert_eq!(
            check(Some("0.4.9"), &updater),
            Err(ForwardError::ReleaseChanged)
        );
        assert_eq!(
            check_confirmed_release("member", "active", Some("0.4.10"), &updater),
            Err(ForwardError::Refused)
        );
        assert_eq!(updater.calls.load(Ordering::SeqCst), 2);

        // Clients that predate confirming a version.
        assert_eq!(check(None, &updater), Ok(()));
        assert_eq!(updater.calls.load(Ordering::SeqCst), 2);

        updater.status.available_release = None;
        assert_eq!(
            check(Some("0.4.10"), &updater),
            Err(ForwardError::ReleaseChanged)
        );
    }

    #[test]
    fn an_owner_rollback_is_forwarded_and_audited_and_a_member_is_refused() {
        let updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.10".to_string(),
            channel: "stable".to_string(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: true,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });

        let member = forward_rollback("member", "active", &updater);
        assert_eq!(member, Err(ForwardError::Refused));
        assert_eq!(updater.rollbacks.load(Ordering::SeqCst), 0);

        let pending = forward_rollback("owner", "pending", &updater);
        assert_eq!(pending, Err(ForwardError::Refused));
        assert_eq!(updater.rollbacks.load(Ordering::SeqCst), 0);

        forward_rollback("owner", "active", &updater).expect("owner rollback");
        assert_eq!(updater.rollbacks.load(Ordering::SeqCst), 1);
        assert_eq!(updater.installs.load(Ordering::SeqCst), 0);

        let audit = rollback_audit(Some("owner-1".to_string()));
        assert_eq!(audit.kind, crate::audit::AuditKind::Update);
        assert_eq!(audit.detail["action"], "rollback");
        assert_eq!(audit.actor_user_id.as_deref(), Some("owner-1"));
    }

    #[test]
    fn an_owner_channel_switch_is_forwarded_and_audited_and_a_member_is_refused() {
        let updater = FakeUpdater::new(ReleaseStatus {
            platform_version: "0.4.10".to_string(),
            channel: "stable".to_string(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            canary_convex_site_url: None,
        });

        let member = forward_switch_channel("member", "active", "canary", &updater);
        assert_eq!(member, Err(ForwardError::Refused));
        assert!(updater.switches.lock().expect("switches").is_empty());

        let pending = forward_switch_channel("owner", "pending", "stable", &updater);
        assert_eq!(pending, Err(ForwardError::Refused));
        assert!(updater.switches.lock().expect("switches").is_empty());

        let canary = forward_switch_channel("owner", "active", "canary", &updater).expect("canary");
        assert_eq!(canary.channel, "canary");

        let stable = forward_switch_channel("owner", "active", "stable", &updater).expect("stable");
        assert_eq!(stable.channel, "stable");
        assert_eq!(
            updater.switches.lock().expect("switches").as_slice(),
            ["canary", "stable"]
        );

        let audit = switch_channel_audit(Some("owner-1".to_string()), "canary");
        assert_eq!(audit.kind, crate::audit::AuditKind::Update);
        assert_eq!(audit.detail["action"], "switchChannel");
        assert_eq!(audit.detail["channel"], "canary");
        assert_eq!(audit.actor_user_id.as_deref(), Some("owner-1"));
        assert_eq!(audit.summary, "switched Release channel to canary");
    }
}
