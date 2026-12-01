//! Browser Local links (ADR-0044): a host-only WebRTC data channel endpoint.
//!
//! The endpoint answers a browser's offer and hands back the answer and a
//! [`Link`] that carries whole messages. It never signs answers or reads what
//! the messages hold: the caller signs the [`Answer`] and owns the protocol.

mod frame;
mod route;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rtc::ice::mdns::MulticastDnsMode;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCPeerConnectionState, RTCSessionDescription, SettingEngineBuilder,
};

use frame::Reassembler;
pub use route::{CandidateKind, Route, RouteEnd};

const GATHERING_TIMEOUT: Duration = Duration::from_secs(5);
const INBOUND_QUEUE: usize = 32;

/// Identifies the Access Client a link belongs to, for the per-client limit.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ClientKey(String);

impl ClientKey {
    pub fn new(key: impl Into<String>) -> Self {
        Self(key.into())
    }
}

#[derive(Debug, Clone)]
pub struct EndpointConfig {
    /// UDP addresses to gather host candidates on. A wildcard address means
    /// every non-loopback interface of that family.
    pub bind: Vec<SocketAddr>,
    pub max_links_per_client: usize,
    /// A link that receives no message for this long is closed.
    pub idle_timeout: Duration,
    /// A link whose browser sends a larger message is closed.
    pub max_message_bytes: usize,
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            bind: vec![
                SocketAddr::from(([0, 0, 0, 0], 0)),
                SocketAddr::from(([0u16; 8], 0)),
            ],
            max_links_per_client: 4,
            idle_timeout: Duration::from_secs(120),
            max_message_bytes: 32 * 1024 * 1024,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    WebRtc(#[from] webrtc::error::Error),
    #[error("ICE gathering did not finish in time")]
    GatheringTimedOut,
    #[error("the answer has no DTLS fingerprint")]
    NoFingerprint,
    #[error("this Access Client already has as many links as it may")]
    TooManyLinks,
    #[error("the link is closed")]
    Closed,
}

/// The endpoint's answer to a browser offer. The caller signs it.
#[derive(Debug, Clone)]
pub struct Answer {
    pub sdp: String,
    /// The answer's `a=fingerprint` value, such as `sha-256 AB:CD:…`.
    pub fingerprint: String,
}

pub struct Endpoint {
    config: EndpointConfig,
    links: Arc<Mutex<HashMap<ClientKey, usize>>>,
}

impl Endpoint {
    pub fn new(config: EndpointConfig) -> Self {
        Self {
            config,
            links: Arc::default(),
        }
    }

    pub async fn accept(&self, client: ClientKey, offer: &str) -> Result<(Answer, Link), Error> {
        let slot = Arc::new(self.reserve(client)?);
        let (gathered_tx, gathered) = oneshot::channel();
        let (events_tx, events) = mpsc::unbounded_channel();
        let handler = Handler {
            gathered: Mutex::new(Some(gathered_tx)),
            events: events_tx,
        };
        let settings = SettingEngineBuilder::new()
            .with_multicast_dns_mode(MulticastDnsMode::Disabled)
            .build();
        let pc: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_setting_engine(settings)
                .with_handler(Arc::new(handler))
                .with_udp_addrs(self.config.bind.clone())
                .build()
                .await?,
        );

        let answer = match answer(pc.as_ref(), offer, gathered).await {
            Ok(answer) => answer,
            Err(error) => {
                let _ = pc.close().await;
                return Err(error);
            }
        };

        let (inbound_tx, inbound) = mpsc::channel(INBOUND_QUEUE);
        let (channel_tx, channel) = watch::channel(None);
        let (close, closed) = oneshot::channel();
        tokio::spawn(drive(Driver {
            pc: pc.clone(),
            events,
            inbound: inbound_tx,
            channel: channel_tx,
            closed,
            slot: slot.clone(),
            idle_timeout: self.config.idle_timeout,
            max_message_bytes: self.config.max_message_bytes,
        }));

        Ok((
            answer,
            Link {
                pc,
                slot,
                inbound,
                channel,
                _close: close,
            },
        ))
    }

    fn reserve(&self, client: ClientKey) -> Result<Slot, Error> {
        let mut links = self.links.lock().unwrap();
        let count = links.entry(client.clone()).or_default();
        if *count >= self.config.max_links_per_client {
            return Err(Error::TooManyLinks);
        }
        *count += 1;
        Ok(Slot {
            links: self.links.clone(),
            client: Mutex::new(Some(client)),
        })
    }
}

/// A link's place in its client's limit, given back once when the link
/// closes, whether the caller dropped it or the endpoint closed it.
struct Slot {
    links: Arc<Mutex<HashMap<ClientKey, usize>>>,
    client: Mutex<Option<ClientKey>>,
}

impl Slot {
    fn release(&self) {
        let Some(client) = self.client.lock().unwrap().take() else {
            return;
        };
        let mut links = self.links.lock().unwrap();
        if let Some(count) = links.get_mut(&client) {
            *count -= 1;
            if *count == 0 {
                links.remove(&client);
            }
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.slot.release();
    }
}

async fn answer(
    pc: &dyn PeerConnection,
    offer: &str,
    gathered: oneshot::Receiver<()>,
) -> Result<Answer, Error> {
    pc.set_remote_description(RTCSessionDescription::offer(offer.to_owned())?)
        .await?;
    let answer = pc.create_answer(None).await?;
    pc.set_local_description(answer).await?;
    tokio::time::timeout(GATHERING_TIMEOUT, gathered)
        .await
        .map_err(|_| Error::GatheringTimedOut)?
        .map_err(|_| Error::GatheringTimedOut)?;
    let sdp = pc
        .local_description()
        .await
        .ok_or(Error::GatheringTimedOut)?
        .sdp;
    let fingerprint = sdp
        .lines()
        .find_map(|line| line.trim().strip_prefix("a=fingerprint:"))
        .ok_or(Error::NoFingerprint)?
        .to_owned();
    Ok(Answer { sdp, fingerprint })
}

/// One browser's data channel. Dropping it closes the link.
pub struct Link {
    pc: Arc<dyn PeerConnection>,
    slot: Arc<Slot>,
    inbound: mpsc::Receiver<Vec<u8>>,
    channel: watch::Receiver<Option<Arc<dyn DataChannel>>>,
    _close: oneshot::Sender<()>,
}

impl Link {
    /// The next whole message, or `None` once the link has closed.
    pub async fn recv(&mut self) -> Option<Vec<u8>> {
        self.inbound.recv().await
    }

    /// The route ICE selected, once the browser has connected.
    pub async fn route(&self) -> Option<Route> {
        let ice = self.pc.sctp().await?.transport().ice_transport();
        let pair = ice.get_selected_candidate_pair().await.ok()??;
        Route::from_pair(pair.local(), pair.remote())
    }

    /// Sends one whole message, waiting for the browser's channel to open.
    pub async fn send(&self, message: &[u8]) -> Result<(), Error> {
        let channel = self
            .channel
            .clone()
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::Closed)?
            .clone()
            .ok_or(Error::Closed)?;
        for frame in frame::split(message) {
            channel.send(frame).await.map_err(|_| Error::Closed)?;
        }
        Ok(())
    }
}

enum Event {
    Channel(Arc<dyn DataChannel>),
    Ended,
}

struct Handler {
    gathered: Mutex<Option<oneshot::Sender<()>>>,
    events: mpsc::UnboundedSender<Event>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete
            && let Some(gathered) = self.gathered.lock().unwrap().take()
        {
            let _ = gathered.send(());
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            let _ = self.events.send(Event::Ended);
        }
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        let _ = self.events.send(Event::Channel(channel));
    }
}

struct Driver {
    pc: Arc<dyn PeerConnection>,
    slot: Arc<Slot>,
    events: mpsc::UnboundedReceiver<Event>,
    inbound: mpsc::Sender<Vec<u8>>,
    channel: watch::Sender<Option<Arc<dyn DataChannel>>>,
    closed: oneshot::Receiver<()>,
    idle_timeout: Duration,
    max_message_bytes: usize,
}

async fn drive(mut driver: Driver) {
    serve(&mut driver).await;
    if let Some(channel) = driver.channel.send_replace(None) {
        let _ = channel.close().await;
    }
    let _ = driver.pc.close().await;
    driver.slot.release();
}

async fn serve(driver: &mut Driver) {
    let mut idle_until = Instant::now() + driver.idle_timeout;
    let mut reassembler = Reassembler::new(driver.max_message_bytes);
    let mut channel: Option<Arc<dyn DataChannel>> = None;
    loop {
        let poll = async {
            match &channel {
                Some(channel) => channel.poll().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = &mut driver.closed => return,
            _ = tokio::time::sleep_until(idle_until) => return,
            event = driver.events.recv() => match event {
                Some(Event::Channel(opened)) if channel.is_none() => {
                    driver.channel.send_replace(Some(opened.clone()));
                    channel = Some(opened);
                }
                Some(Event::Channel(extra)) => {
                    let _ = extra.close().await;
                }
                Some(Event::Ended) | None => return,
            },
            event = poll => match event {
                Some(DataChannelEvent::OnMessage(message)) => {
                    idle_until = Instant::now() + driver.idle_timeout;
                    match reassembler.push(&message.data) {
                        Ok(Some(whole)) => {
                            if driver.inbound.send(whole).await.is_err() {
                                return;
                            }
                        }
                        Ok(None) => {}
                        Err(_) => return,
                    }
                }
                Some(DataChannelEvent::OnClose) | None => return,
                Some(_) => {}
            },
        }
    }
}
