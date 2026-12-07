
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

    pub fn subscribe(&self) -> broadcast::Receiver<Uuid> {
        self.revoked.subscribe()
    }
}
