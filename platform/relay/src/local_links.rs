//! The Local links open to this Controller (ADR-0044), as the handler sees
//! them: somewhere to send sealed pushes. A Local link listener opens one
//! per connection, tags each request it carries with its
//! [`LocalLinkId`], and forwards what arrives on the receiver. Dropping the
//! receiver closes the link.

use std::collections::HashMap;
use std::sync::Mutex;

use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;
use tracing::debug;

use nemu_home::relay_crypto::envelope::SealedPush;

/// Sealed pushes one Local link holds while its listener catches up. A push
/// past this is dropped: the client resyncs on its next watch renewal.
const PUSH_QUEUE: usize = 256;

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
    links: HashMap<LocalLinkId, mpsc::Sender<SealedPush>>,
}

impl LocalLinks {
    fn lock(&self) -> std::sync::MutexGuard<'_, LinkTable> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Opens a link. Its pushes arrive on the receiver until it is dropped.
    pub fn open(&self) -> (LocalLinkId, mpsc::Receiver<SealedPush>) {
        let (pushes, receiver) = mpsc::channel(PUSH_QUEUE);
        let mut table = self.lock();
        table.links.retain(|_, link| !link.is_closed());
        table.next += 1;
        let id = LocalLinkId(table.next);
        table.links.insert(id, pushes);
        (id, receiver)
    }

    pub(crate) fn is_open(&self, id: LocalLinkId) -> bool {
        self.lock()
            .links
            .get(&id)
            .is_some_and(|link| !link.is_closed())
    }

    /// Resolves once the link is closed.
    pub(crate) fn closed(&self, id: LocalLinkId) -> impl Future<Output = ()> + use<> {
        let link = self.lock().links.get(&id).cloned();
        async move {
            if let Some(link) = link {
                link.closed().await;
            }
        }
    }

    /// Hands `push` to the link. Returns `false` once the link is closed.
    pub(crate) fn send(&self, id: LocalLinkId, push: SealedPush) -> bool {
        let Some(link) = self.lock().links.get(&id).cloned() else {
            return false;
        };
        match link.try_send(push) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                debug!("a Local link fell behind; dropping a push");
                true
            }
            Err(TrySendError::Closed(_)) => false,
        }
    }
}
