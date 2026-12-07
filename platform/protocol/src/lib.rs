
use serde::{Deserialize, Deserializer};

pub fn required_nullable<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DecisionBody {
    Approve,
    Deny,
}

pub mod relay_error {
    pub const UNSUPPORTED_ACTION: &str = "unsupported_action";
    pub const PROTOCOL_MISMATCH: &str = "protocol_mismatch";
    pub const NEEDS_LOCAL_LINK: &str = "needs_local_link";
    pub const TAIL_NEEDS_LAN: &str = "tail_needs_lan";
    pub const WATCH_UNAVAILABLE: &str = "watch_unavailable";
    pub const HISTORY_UNAVAILABLE: &str = "history_unavailable";
    pub const REQUEST_ID_REUSED: &str = "request_id_reused";
    pub const OUTCOME_UNKNOWN: &str = "outcome_unknown";
    pub const RETIRED_EPOCH: &str = "retired_epoch";
    pub const REQUEST_EXPIRED: &str = "request_expired";
    pub const REPLAYED: &str = "replayed";
    pub const OUTSIDE_WINDOW: &str = "outside_window";
    pub const INTERNAL_ERROR: &str = "internal_error";
}
