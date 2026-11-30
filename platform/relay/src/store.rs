//! How the Relay transport keys a sealed request: the body hash its stored
//! outcome is matched by, and the Command ledger ID of a Command. The replay
//! windows and stored outcomes themselves live in
//! `nemu_home::relay_requests`.

use sha2::{Digest, Sha256};
use uuid::Uuid;

pub fn body_hash(plaintext: &[u8]) -> [u8; 32] {
    Sha256::digest(plaintext).into()
}

/// The Command ledger ID of a Command sent over Relay. Scoped to the Access
/// Client, so two clients' requestIds never meet, and short enough for the
/// ledger whatever the requestId's length.
pub fn command_ledger_id(access_client_id: Uuid, request_id: &str) -> String {
    format!(
        "relay:{access_client_id}:{}",
        hex::encode(Sha256::digest(request_id.as_bytes()))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_ledger_ids_are_scoped_and_bounded() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        assert_ne!(command_ledger_id(a, "r1"), command_ledger_id(b, "r1"));
        assert_ne!(command_ledger_id(a, "r1"), command_ledger_id(a, "r2"));
        let long = "x".repeat(256);
        assert!(nemu_home::ledger::valid_command_id(&command_ledger_id(
            a, &long
        )));
    }
}
