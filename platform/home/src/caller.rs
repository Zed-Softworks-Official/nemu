//! Who is calling an operation.

use uuid::Uuid;

/// An Access Client paired with CPace, authenticated by a Local session on
/// the home network or by a sealed request over Relay.
#[derive(Debug, Clone)]
pub struct AuthenticatedClient {
    pub access_client_id: Uuid,
    pub label: String,
    /// The Account of the caller's Membership. The role is looked up from it
    /// on every request; no credential carries one.
    pub user_id: Option<String>,
}
