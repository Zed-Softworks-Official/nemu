//! Wire items the two Client–Controller transports share (ADR-0023):
//! WebSocket and HTTP in `nemu-api`, and Relay in `nemu-relay`.
//!
//! Only what both transports read or write the same way belongs here. Domain
//! response types stay in `nemu-home` with their `Serialize` derives, so
//! both transports send the same bytes without a second copy of each type.
//! This crate has no workspace dependencies.

use serde::{Deserialize, Deserializer};

/// A field that must be present but may be `null`.
///
/// Serde treats a missing `Option` field as `None`; with `deserialize_with`
/// and no `default`, a missing field is an error instead.
pub fn required_nullable<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

/// `accessClientApprovalDecisionSchema`: an approver's answer to an Access
/// Client approval request, over LAN and Relay alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DecisionBody {
    Approve,
    Deny,
}
