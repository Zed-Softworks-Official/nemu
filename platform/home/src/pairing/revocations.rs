//! Access Client revocations: one broadcast of every Access Client whose
//! access just ended (Leaving a Home, removing a Member, revoking a device).
//! Whatever an Access Client holds open subscribes here and ends at once:
//! Relay capability watches and WebSockets.

use tokio::sync::broadcast;
use uuid::Uuid;

pub struct AccessClientRevocations {
    revoked: broadcast::Sender<Uuid>,
}

impl Default for AccessClientRevocations {
    fn default() -> Self {
        Self {
            revoked: broadcast::channel(64).0,
        }
    }
}

impl AccessClientRevocations {
    pub(crate) fn announce(&self, access_client_id: Uuid) {
        let _ = self.revoked.send(access_client_id);
    }

    /// Access Client IDs as their access ends.
    pub fn subscribe(&self) -> broadcast::Receiver<Uuid> {
        self.revoked.subscribe()
    }
}
