//! The Local links open to this Controller (ADR-0044), as the handler sees
//! them: somewhere to send sealed pushes. A Local link listener opens one
//! per connection, tags each request it carries with its
//! [`LocalLinkId`], and forwards what arrives on its [`Pushes`]. Dropping
//! them closes the link.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tracing::debug;
use uuid::Uuid;

use nemu_home::relay_crypto::envelope::SealedPush;

/// Sealed pushes one Local link holds while its listener catches up. A push
/// past this closes the link rather than be lost, so the client falls back
/// and resyncs instead of watching state that silently went stale.
const PUSH_QUEUE: usize = 256;

/// Local links one Access Client may hold open at once, whatever carries
/// them.
pub const MAX_LINKS_PER_CLIENT: usize = 4;

/// One open Local link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LocalLinkId(u64);

#[derive(Default)]
pub struct LocalLinks {
    open: Mutex<LinkTable>,
}

#[derive(Default)]
struct LinkTable {
    next: u64,
    links: HashMap<LocalLinkId, Entry>,
}

struct Entry {
    pushes: mpsc::Sender<SealedPush>,
    /// The first Access Client authenticated on the link.
    client: Option<Uuid>,
    /// When that client last sent a request on the link.
    heard_at: Instant,
    /// Never sent on: removing the entry drops it, which ends [`Pushes`].
    _open: watch::Sender<()>,
}

/// The pushes for one Local link, as its listener reads them.
pub struct Pushes {
    pushes: mpsc::Receiver<SealedPush>,
    open: watch::Receiver<()>,
}

impl Pushes {
    /// The next push, or `None` once the link must close: it fell a full
    /// queue behind and a push was lost.
    pub async fn recv(&mut self) -> Option<SealedPush> {
        tokio::select! {
            biased;
            _ = self.open.changed() => None,
            push = self.pushes.recv() => push,
        }
    }
}

impl LocalLinks {
    fn lock(&self) -> std::sync::MutexGuard<'_, LinkTable> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Opens a link. Its pushes arrive on the receiver until it is dropped.
    pub fn open(&self) -> (LocalLinkId, Pushes) {
        let (pushes, receiver) = mpsc::channel(PUSH_QUEUE);
        let (open, open_receiver) = watch::channel(());
        let mut table = self.lock();
        table.links.retain(|_, link| !link.pushes.is_closed());
        table.next += 1;
        let id = LocalLinkId(table.next);
        table.links.insert(
            id,
            Entry {
                pushes,
                client: None,
                heard_at: Instant::now(),
                _open: open,
            },
        );
        let pushes = Pushes {
            pushes: receiver,
            open: open_receiver,
        };
        (id, pushes)
    }

    pub(crate) fn is_open(&self, id: LocalLinkId) -> bool {
        self.lock()
            .links
            .get(&id)
            .is_some_and(|link| !link.pushes.is_closed())
    }

    /// Resolves once the link is closed.
    pub(crate) fn closed(&self, id: LocalLinkId) -> impl Future<Output = ()> + use<> {
        let link = self.lock().links.get(&id).map(|link| link.pushes.clone());
        async move {
            if let Some(link) = link {
                link.closed().await;
            }
        }
    }

    /// Lets `client` use the link, which it claims if no client has yet.
    /// A client already holding [`MAX_LINKS_PER_CLIENT`] other open links
    /// may not: the link is closed instead, and this returns `false`.
    pub(crate) fn claim(&self, id: LocalLinkId, client: Uuid) -> bool {
        let mut table = self.lock();
        let held = table
            .links
            .values()
            .filter(|link| link.client == Some(client) && !link.pushes.is_closed())
            .count();
        let Some(link) = table.links.get_mut(&id) else {
            return true;
        };
        if link.client.is_some() || link.pushes.is_closed() {
            return true;
        }
        if held >= MAX_LINKS_PER_CLIENT {
            debug!("an Access Client opened more Local links than it may; closing one");
            table.links.remove(&id);
            return false;
        }
        link.client = Some(client);
        true
    }

    /// Whether an Access Client has claimed the link.
    pub fn is_claimed(&self, id: LocalLinkId) -> bool {
        self.lock()
            .links
            .get(&id)
            .is_some_and(|link| link.client.is_some())
    }

    /// Notes that the link's Access Client just sent a request on it.
    pub(crate) fn heard(&self, id: LocalLinkId) {
        if let Some(link) = self.lock().links.get_mut(&id) {
            link.heard_at = Instant::now();
        }
    }

    /// When the link's Access Client last sent a request on it, or `None`
    /// once the link is closed.
    pub(crate) fn heard_at(&self, id: LocalLinkId) -> Option<Instant> {
        self.lock()
            .links
            .get(&id)
            .filter(|link| !link.pushes.is_closed())
            .map(|link| link.heard_at)
    }

    /// Hands `push` to the link. Returns `false` once the link is closed,
    /// and closes a link whose queue is full.
    pub(crate) fn send(&self, id: LocalLinkId, push: SealedPush) -> bool {
        let mut table = self.lock();
        let Some(link) = table.links.get(&id) else {
            return false;
        };
        match link.pushes.try_send(push) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                debug!("a Local link fell a full queue behind; closing it");
                table.links.remove(&id);
                false
            }
            Err(TrySendError::Closed(_)) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    fn push(counter: u64) -> SealedPush {
        serde_json::from_value(json!({
            "header": {
                "controllerId": "controller",
                "identityEpoch": 1,
                "accessClientId": "client",
                "requestId": "watch",
                "counter": counter,
            },
            "ciphertext": "AA",
            "signature": "AA",
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn a_link_that_falls_a_full_queue_behind_closes_rather_than_lose_a_push() {
        let links = OpenLinks::default();
        let (id, mut pushes) = links.open();
        for counter in 1..=PUSH_QUEUE as u64 {
            assert!(links.send(id, push(counter)));
        }

        assert!(!links.send(id, push(PUSH_QUEUE as u64 + 1)));
        assert!(!links.is_open(id));
        let next = tokio::time::timeout(Duration::from_secs(1), pushes.recv()).await;
        assert_eq!(next, Ok(None), "the link stayed open after losing a push");
    }
}
