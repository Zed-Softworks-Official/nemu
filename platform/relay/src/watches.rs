//! Capability watches, and their sealed pushes (ADR-0001, NEM-132,
//! NEM-123, ADR-0044).
//!
//! An Access Client registers a watch with a sealed `watchCapabilityChanges`
//! request. The watch keeps that request's header and the push key exported
//! from its HPKE context, and is bound to the Access Client, not to a
//! bearer token. Every capability change, and every commissioning step, is
//! then sealed once per live watch under its push key, with the watch's own
//! counter as the nonce, and signed by the Controller, so Convex stores only
//! the clear push header and an opaque ciphertext.
//!
//! Commissioning progress rides the capability watch rather than a watch of
//! its own: every Access Client that follows the Home over Relay already
//! holds one, so progress needs no extra registration, renewal or poll, and
//! one counter orders progress and state changes together. Progress goes to
//! every live watch, as it goes to every LAN WebSocket. It is only enums
//! (`commissioning_progress.rs`), so it carries no pairing code, passcode or
//! Wi-Fi credential. Starting commissioning stays LAN-only (NEM-98).
//!
//! Access Client approval requests ride it too, as they are created,
//! decided or expire, but only to the watches of eligible approvers:
//! Owners, and the Access Clients of the requesting Membership. The role is
//! read per request, and a missed one is still in `listAccessClientApprovals`.
//!
//! A watch is registered on a path, a Local link or the Relay, and its
//! pushes go back down it. An Access Client gets each push on one path: its
//! watches on an open Local link if it has any, otherwise its Relay watches.
//! A watch on a closed Local link ends.
//!
//! A watch ends when its TTL passes, when the Access Client renews it (the
//! renewal names the watch it replaces), and at once when the Access Client
//! is revoked: Leaving a Home, removing a Member, or revoking a device all
//! announce it on `Home::revocations`, which ends its watches here.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use ed25519_dalek::SigningKey;
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::handler::RequestPath;
use crate::open_links::OpenLinks;
use crate::state::RelayState;
use nemu_home::capabilities::CapabilityChange;
use nemu_home::events::DeviceEvent;
use nemu_home::pairing::access_clients::find_access_client;
use nemu_home::pairing::approvals::AccessClientApproval;
use nemu_home::pairing::outbox::ConvexDeployment;
use nemu_home::pairing::tombstones::access_client_status;
use nemu_home::relay_crypto::envelope::{
    AccessClientStatus, RequestHeader, RequestKeys, SealedPush, seal_push,
};

/// How long a watch lives without a renewal. Clients renew every 20 s.
pub(crate) const CAPABILITY_WATCH_TTL: Duration = Duration::from_secs(45);

/// Live watches one Access Client may hold, one per open tab or app. The
/// oldest is dropped past this.
pub(crate) const MAX_WATCHES_PER_ACCESS_CLIENT: usize = 8;

struct Watch {
    access_client_id: Uuid,
    path: RequestPath,
    header: RequestHeader,
    keys: RequestKeys,
    /// The counter of the last push sealed on this watch; pushes start at 1.
    last_counter: u64,
    expires_at: Instant,
}

/// The Controller's live capability watches. Memory only: a restart ends
/// every watch, and clients register again on their next renewal.
#[derive(Default)]
pub struct CapabilityWatches {
    watches: Mutex<Vec<Watch>>,
}

impl CapabilityWatches {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Watch>> {
        self.watches.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers the watch `header` asked for, replacing the Access
    /// Client's watch `renews` names.
    pub(crate) fn register(
        &self,
        access_client_id: Uuid,
        path: RequestPath,
        header: RequestHeader,
        keys: RequestKeys,
        renews: Option<&str>,
        now: Instant,
    ) {
        let mut watches = self.lock();
        watches.retain(|watch| {
            watch.expires_at > now
                && !(watch.access_client_id == access_client_id
                    && (Some(watch.header.request_id.as_str()) == renews
                        || watch.header.request_id == header.request_id))
        });
        let held = watches
            .iter()
            .filter(|watch| watch.access_client_id == access_client_id)
            .count();
        if held >= MAX_WATCHES_PER_ACCESS_CLIENT
            && let Some(oldest) = watches
                .iter()
                .position(|watch| watch.access_client_id == access_client_id)
        {
            watches.remove(oldest);
        }
        watches.push(Watch {
            access_client_id,
            path,
            header,
            keys,
            last_counter: 0,
            expires_at: now + CAPABILITY_WATCH_TTL,
        });
    }

    /// Ends every watch of a revoked Access Client.
    pub(crate) fn end(&self, access_client_id: Uuid) {
        self.lock()
            .retain(|watch| watch.access_client_id != access_client_id);
    }

    fn access_client_ids(&self) -> Vec<Uuid> {
        let mut ids: Vec<Uuid> = self
            .lock()
            .iter()
            .map(|watch| watch.access_client_id)
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// Seals `plaintext` once per watch live at `now` on its Access
    /// Client's chosen path, each under its own push key and next counter.
    /// With `to`, only those Access Clients' watches get it.
    fn seal(
        &self,
        plaintext: &[u8],
        signing_key: &SigningKey,
        links: &OpenLinks,
        now: Instant,
        to: Option<&[Uuid]>,
    ) -> Vec<Push> {
        let mut watches = self.lock();
        watches.retain(|watch| {
            watch.expires_at > now
                && match watch.path {
                    RequestPath::LocalLink(link) => links.is_open(link),
                    RequestPath::Relay(_) => true,
                }
        });
        let linked: Vec<Uuid> = watches
            .iter()
            .filter(|watch| matches!(watch.path, RequestPath::LocalLink(_)))
            .map(|watch| watch.access_client_id)
            .collect();
        watches
            .iter_mut()
            .filter(|watch| {
                matches!(watch.path, RequestPath::LocalLink(_))
                    || !linked.contains(&watch.access_client_id)
            })
            .filter(|watch| to.is_none_or(|to| to.contains(&watch.access_client_id)))
            .filter_map(|watch| {
                let counter = watch.last_counter + 1;
                let sealed =
                    seal_push(&watch.header, &watch.keys, counter, plaintext, signing_key).ok()?;
                watch.last_counter = counter;
                Some(Push {
                    path: watch.path,
                    sealed,
                })
            })
            .collect()
    }
}

/// A sealed push for the Relay mailbox of a Convex deployment.
pub(crate) type RelayPush = (ConvexDeployment, SealedPush);

/// One sealed push, and the path it goes down.
pub(crate) struct Push {
    pub(crate) path: RequestPath,
    pub(crate) sealed: SealedPush,
}

impl Push {
    /// Sends the push down its path: over the Relay to `relay`, or to its
    /// Local link. The Relay never holds up a Local link: a Relay push is
    /// dropped when Convex is not configured or has fallen a full queue
    /// behind, and its watch's next push skips a counter, so its client
    /// re-reads the capability snapshot.
    pub(crate) fn deliver(self, links: &OpenLinks, relay: &mpsc::Sender<RelayPush>) {
        match self.path {
            RequestPath::Relay(deployment) => match relay.try_send((deployment, self.sealed)) {
                Ok(()) | Err(TrySendError::Closed(_)) => {}
                Err(TrySendError::Full(_)) => {
                    warn!("the Relay fell a full queue behind; dropping a push")
                }
            },
            RequestPath::LocalLink(link) => {
                links.send(link, self.sealed);
            }
        }
    }
}

/// Ends the watch again if its Access Client was revoked between opening
/// the request and registering it, so a revocation is never outrun.
pub(crate) async fn register(
    state: &RelayState,
    access_client_id: Uuid,
    path: RequestPath,
    header: &RequestHeader,
    keys: &RequestKeys,
    renews: Option<&str>,
) -> Result<(), String> {
    state.capability_watches.register(
        access_client_id,
        path,
        header.clone(),
        keys.clone(),
        renews,
        Instant::now(),
    );
    let status = access_client_status(&state.home.db, &access_client_id.to_string()).await?;
    if !matches!(status, AccessClientStatus::Active { .. }) {
        state.capability_watches.end(access_client_id);
    }
    Ok(())
}

/// Seals capability changes, commissioning progress and approval requests
/// for the live watches, ending the watches of revoked Access Clients first.
pub(crate) struct CapabilityPushes {
    state: RelayState,
    revocations: broadcast::Receiver<Uuid>,
    changes: broadcast::Receiver<CapabilityChange>,
    events: broadcast::Receiver<DeviceEvent>,
    approvals: broadcast::Receiver<AccessClientApproval>,
}

impl CapabilityPushes {
    /// Subscribes at once, so nothing emitted after this is missed.
    pub(crate) fn new(state: RelayState) -> Self {
        let revocations = state.home.revocations.subscribe();
        let changes = state.home.capabilities.subscribe();
        let events = state.home.events.subscribe();
        let approvals = state.home.approvals.subscribe();
        Self {
            state,
            revocations,
            changes,
            events,
            approvals,
        }
    }

    /// The sealed pushes of `event`, one per live watch on its Access
    /// Client's chosen path.
    pub(crate) async fn seal(&mut self, event: &DeviceEvent) -> Vec<Push> {
        self.seal_at(event, Instant::now()).await
    }

    pub(crate) async fn seal_at(&mut self, event: &DeviceEvent, now: Instant) -> Vec<Push> {
        self.end_revoked().await;
        let Ok(plaintext) = serde_json::to_vec(event) else {
            return Vec::new();
        };
        self.state.capability_watches.seal(
            &plaintext,
            &self.state.home.identity.keypair.signing_key,
            &self.state.open_links,
            now,
            None,
        )
    }

    /// The sealed pushes of `approval`, one per live watch of an eligible
    /// approver on its chosen path.
    pub(crate) async fn seal_approval(&mut self, approval: &AccessClientApproval) -> Vec<Push> {
        self.end_revoked().await;
        let approvers = self.approvers(approval).await;
        let message = serde_json::json!({ "type": "accessClientApproval", "approval": approval });
        self.state.capability_watches.seal(
            message.to_string().as_bytes(),
            &self.state.home.identity.keypair.signing_key,
            &self.state.open_links,
            Instant::now(),
            Some(&approvers),
        )
    }

    /// The watching Access Clients whose Membership may decide `approval`.
    async fn approvers(&self, approval: &AccessClientApproval) -> Vec<Uuid> {
        let mut approvers = Vec::new();
        for id in self.state.capability_watches.access_client_ids() {
            match find_access_client(&self.state.home.db, id).await {
                Ok(Some((_, member))) if approval.eligible(&member) => approvers.push(id),
                Ok(_) => {}
                Err(error) => warn!(%error, "approval push check failed; skipping the watch"),
            }
        }
        approvers
    }

    /// Ends the watches of every Access Client revoked since the last call.
    async fn end_revoked(&mut self) {
        loop {
            match self.revocations.try_recv() {
                Ok(id) => self.state.capability_watches.end(id),
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
                Err(TryRecvError::Lagged(_)) => self.end_unless_active().await,
            }
        }
    }

    /// Revocations were missed: asks the database about every watcher.
    async fn end_unless_active(&self) {
        for id in self.state.capability_watches.access_client_ids() {
            match access_client_status(&self.state.home.db, &id.to_string()).await {
                Ok(AccessClientStatus::Active { .. }) => {}
                Ok(_) => self.state.capability_watches.end(id),
                // Fail closed: the client registers again on its renewal.
                Err(error) => {
                    warn!(%error, "capability watch check failed; ending the watch");
                    self.state.capability_watches.end(id);
                }
            }
        }
    }

    /// Seals every capability change, commissioning step and approval
    /// request until the service stops, handing each Relay push to `out`
    /// and each Local link push to its link, in order. A revocation ends
    /// its watches as it arrives.
    pub(crate) async fn run(mut self, out: mpsc::Sender<RelayPush>) {
        let mut revocations_open = true;
        let mut events_open = true;
        let mut approvals_open = true;
        loop {
            let pushes = tokio::select! {
                biased;
                revoked = self.revocations.recv(), if revocations_open => {
                    match revoked {
                        Ok(id) => self.state.capability_watches.end(id),
                        Err(RecvError::Lagged(_)) => self.end_unless_active().await,
                        Err(RecvError::Closed) => revocations_open = false,
                    }
                    continue;
                }
                approval = self.approvals.recv(), if approvals_open => match approval {
                    Ok(approval) => self.seal_approval(&approval).await,
                    // Missed requests are still in the approval list.
                    Err(RecvError::Lagged(skipped)) => {
                        debug!(skipped, "approval pushes lagged");
                        continue;
                    }
                    Err(RecvError::Closed) => {
                        approvals_open = false;
                        continue;
                    }
                },
                change = self.changes.recv() => {
                    let event = match change {
                        Ok(change) => DeviceEvent::from_capability_change(change),
                        Err(RecvError::Lagged(skipped)) => {
                            warn!(skipped, "capability pushes lagged; pushing a snapshot");
                            DeviceEvent::from_capability_snapshot(self.state.home.capabilities.snapshot())
                        }
                        Err(RecvError::Closed) => return,
                    };
                    self.seal(&event).await
                }
                event = self.events.recv(), if events_open => match event {
                    Ok(event) if relay_pushes(&event) => self.seal(&event).await,
                    Ok(_) => continue,
                    // Commissioning progress is transient: a skipped step is
                    // followed by the next. The others are not, so clients
                    // read them again.
                    Err(RecvError::Lagged(skipped)) => {
                        warn!(skipped, "Home event pushes lagged; telling clients to read again");
                        self.seal(&DeviceEvent::HomeEventsMissed).await
                    }
                    Err(RecvError::Closed) => {
                        events_open = false;
                        continue;
                    }
                },
            };
            for push in pushes {
                push.deliver(&self.state.open_links, &out);
            }
        }
    }
}

/// Whether a Home event goes to the watches. The Protocol-neutral
/// commissioning step, Automation changes and finished runs (ids only), and
/// the Home setting and Automation attention changes do: capability changes
/// come from their own subscription, and the older commissioning and
/// interview events carry free text, so they stay on the LAN WebSocket.
fn relay_pushes(event: &DeviceEvent) -> bool {
    matches!(
        event,
        DeviceEvent::CommissioningStep(_)
            | DeviceEvent::AutomationChanged { .. }
            | DeviceEvent::AutomationRunFinished { .. }
            | DeviceEvent::HomeTimezoneChanged
            | DeviceEvent::HomeLocationChanged
            | DeviceEvent::AutomationAttentionChanged
    )
}
