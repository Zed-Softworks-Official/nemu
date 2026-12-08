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
use nemu_home::pairing::approvals::AccessClientApproval;
use nemu_home::pairing::outbox::ConvexDeployment;
use nemu_home::pairing::tombstones::{
    AccessClientLookup, access_client_status, authenticate_access_client,
};
use nemu_home::relay_crypto::envelope::{
    AccessClientStatus, RequestHeader, RequestKeys, SealedPush, seal_push,
};

pub(crate) const CAPABILITY_WATCH_TTL: Duration = Duration::from_secs(45);

pub(crate) const MAX_WATCHES_PER_ACCESS_CLIENT: usize = 8;

struct Watch {
    access_client_id: Uuid,
    path: RequestPath,
    header: RequestHeader,
    keys: RequestKeys,
    last_counter: u64,
    expires_at: Instant,
}

#[derive(Default)]
pub struct CapabilityWatches {
    watches: Mutex<Vec<Watch>>,
}

impl CapabilityWatches {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Watch>> {
        self.watches.lock().unwrap_or_else(|e| e.into_inner())
    }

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

pub(crate) type RelayPush = (ConvexDeployment, SealedPush);

pub(crate) struct Push {
    pub(crate) path: RequestPath,
    pub(crate) sealed: SealedPush,
}

impl Push {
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

pub(crate) struct CapabilityPushes {
    state: RelayState,
    revocations: broadcast::Receiver<Uuid>,
    changes: broadcast::Receiver<CapabilityChange>,
    events: broadcast::Receiver<DeviceEvent>,
    approvals: broadcast::Receiver<AccessClientApproval>,
}

impl CapabilityPushes {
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

    async fn approvers(&self, approval: &AccessClientApproval) -> Vec<Uuid> {
        let mut approvers = Vec::new();
        for id in self.state.capability_watches.access_client_ids() {
            match authenticate_access_client(&self.state.home.db, &id.to_string()).await {
                Ok(AccessClientLookup {
                    client: Some((_, member)),
                    ..
                }) if approval.eligible(&member) => approvers.push(id),
                Ok(AccessClientLookup { client: None, .. }) => {
                    self.state.capability_watches.end(id)
                }
                Ok(_) => {}
                Err(error) => warn!(%error, "approval push check failed; skipping the watch"),
            }
        }
        approvers
    }

    async fn end_revoked(&mut self) {
        loop {
            match self.revocations.try_recv() {
                Ok(id) => self.state.capability_watches.end(id),
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
                Err(TryRecvError::Lagged(_)) => self.end_unless_active().await,
            }
        }
    }

    async fn end_unless_active(&self) {
        for id in self.state.capability_watches.access_client_ids() {
            match access_client_status(&self.state.home.db, &id.to_string()).await {
                Ok(AccessClientStatus::Active { .. }) => {}
                Ok(_) => self.state.capability_watches.end(id),
                Err(error) => {
                    warn!(%error, "capability watch check failed; ending the watch");
                    self.state.capability_watches.end(id);
                }
            }
        }
    }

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
