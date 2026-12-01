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

/// The `error.code` values the Relay transport answers with itself, before
/// or around a domain operation. Domain errors carry their own codes.
///
/// `unknown_access_client` and `tombstoned_access_client` are not here: the
/// LAN session check in `nemu-home` answers with them too, and that crate
/// can't depend on this one.
pub mod relay_error {
    /// The action is unknown to this Controller, or needs the Home network.
    pub const UNSUPPORTED_ACTION: &str = "unsupported_action";
    /// The request opened but its action could not be read.
    pub const PROTOCOL_MISMATCH: &str = "protocol_mismatch";
    /// A pairing handshake arrived over the Relay: it runs only on a Local
    /// link.
    pub const NEEDS_LOCAL_LINK: &str = "needs_local_link";
    /// A Service log tail arrived over Relay: it runs only over LAN.
    pub const TAIL_NEEDS_LAN: &str = "tail_needs_lan";
    /// A capability watch could not be registered.
    pub const WATCH_UNAVAILABLE: &str = "watch_unavailable";
    /// A History reply could not be built.
    pub const HISTORY_UNAVAILABLE: &str = "history_unavailable";
    /// The requestId was already used for a different body.
    pub const REQUEST_ID_REUSED: &str = "request_id_reused";
    /// A retried write never finished, and is not run twice.
    pub const OUTCOME_UNKNOWN: &str = "outcome_unknown";
    /// The request names an identity epoch the Controller has retired.
    pub const RETIRED_EPOCH: &str = "retired_epoch";
    /// The request arrived past its expiry and the allowed clock skew.
    pub const REQUEST_EXPIRED: &str = "request_expired";
    /// The request's counter was already seen.
    pub const REPLAYED: &str = "replayed";
    /// The request's counter is below the replay window.
    pub const OUTSIDE_WINDOW: &str = "outside_window";
    /// The Controller failed to handle the request.
    pub const INTERNAL_ERROR: &str = "internal_error";
}
