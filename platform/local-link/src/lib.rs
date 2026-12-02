//! Browser Local links (ADR-0044): a host-only WebRTC data channel endpoint.
//!
//! The endpoint answers a browser's offer and hands back the answer and a
//! [`Link`] that carries whole messages. Every link of one endpoint shares
//! one UDP port per local address. It never signs answers or reads what
//! the messages hold: the caller signs the [`Answer`] and owns the protocol.

mod frame;
mod mux;
mod route;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rtc::ice::mdns::MulticastDnsMode;
use rtc::peer_connection::RTCPeerConnection;
use rtc::peer_connection::RTCPeerConnectionBuilder;
use rtc::peer_connection::configuration::setting_engine::SettingEngineBuilder;
use rtc::peer_connection::event::{RTCDataChannelEvent, RTCPeerConnectionEvent};
use rtc::peer_connection::message::RTCMessage;
use rtc::peer_connection::sdp::RTCSessionDescription;
use rtc::peer_connection::state::RTCPeerConnectionState;
use rtc::peer_connection::transport::{CandidateConfig, CandidateHostConfig, RTCIceCandidate};
use rtc::sansio::Protocol;
use rtc::shared::{TaggedBytesMut, TransportContext, TransportProtocol};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

use frame::Reassembler;
use mux::{Mux, Packet, Registration};
pub use route::{CandidateKind, Route, RouteEnd, same_home_network};

const INBOUND_QUEUE: usize = 32;
const PACKET_QUEUE: usize = 256;
const COMMAND_QUEUE: usize = 8;

/// Identifies who opened a link before it carries an Access Client's
/// requests (an Account, for a browser), for the per-client limit.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ClientKey(String);

impl ClientKey {
    pub fn new(key: impl Into<String>) -> Self {
        Self(key.into())
    }
}

#[derive(Debug, Clone)]
pub struct EndpointConfig {
    /// UDP addresses every link listens on; all links share each address's
    /// port. A wildcard address means every non-loopback interface of that
    /// family. Port `0` picks one port per address, bound on first use.
    pub bind: Vec<SocketAddr>,
    pub max_links_per_client: usize,
    /// A link whose browser has not opened its data channel this long after
    /// the answer is closed.
    pub connect_timeout: Duration,
    /// A link that receives no message for this long after it opens is closed.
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
            connect_timeout: Duration::from_secs(30),
            idle_timeout: Duration::from_secs(120),
            max_message_bytes: 32 * 1024 * 1024,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    WebRtc(#[from] rtc::shared::error::Error),
    #[error("the endpoint could not listen: {0}")]
    Listen(#[from] std::io::Error),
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

/// Answers offers and drives their links. Dropping it closes every link
/// and, with them, its sockets.
pub struct Endpoint {
    config: EndpointConfig,
    links: Arc<Mutex<HashMap<ClientKey, usize>>>,
    mux: Arc<Mux>,
    open: watch::Sender<()>,
}

impl Endpoint {
    pub fn new(config: EndpointConfig) -> Self {
        Self {
            config,
            links: Arc::default(),
            mux: Arc::default(),
            open: watch::Sender::new(()),
        }
    }

    pub async fn accept(&self, client: ClientKey, offer: &str) -> Result<(Answer, Link), Error> {
        let slot = Arc::new(self.reserve(client)?);
        let locals = self.mux.listen(&self.config.bind)?;
        let (pc, answer, ufrag) = answer(offer, &locals)?;

        let (packets_tx, packets) = mpsc::channel(PACKET_QUEUE);
        let registration = self.mux.register(ufrag, &locals, packets_tx);
        let (inbound_tx, inbound) = mpsc::channel(INBOUND_QUEUE);
        let (commands_tx, commands) = mpsc::channel(COMMAND_QUEUE);
        tokio::spawn(drive(Driver {
            pc,
            mux: self.mux.clone(),
            endpoint: self.open.subscribe(),
            _registration: registration,
            slot: slot.clone(),
            packets,
            commands,
            inbound: inbound_tx,
            channel: None,
            connect_timeout: self.config.connect_timeout,
            idle_timeout: self.config.idle_timeout,
            max_message_bytes: self.config.max_message_bytes,
        }));

        Ok((
            answer,
            Link {
                slot,
                inbound,
                commands: commands_tx,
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

impl Drop for Slot {
    fn drop(&mut self) {
        self.release();
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.slot.release();
    }
}

fn answer(
    offer: &str,
    locals: &[SocketAddr],
) -> Result<(RTCPeerConnection, Answer, String), Error> {
    let settings = SettingEngineBuilder::new()
        .with_multicast_dns_mode(MulticastDnsMode::Disabled)
        .build();
    let mut pc = RTCPeerConnectionBuilder::new()
        .with_setting_engine(settings)
        .build(std::time::Instant::now())?;
    pc.set_remote_description(
        std::time::Instant::now(),
        RTCSessionDescription::offer(offer.to_owned())?,
    )?;
    for local in locals {
        let candidate = CandidateHostConfig {
            base_config: CandidateConfig {
                network: "udp".to_owned(),
                address: local.ip().to_string(),
                port: local.port(),
                component: 1,
                ..CandidateConfig::default()
            },
            ..CandidateHostConfig::default()
        }
        .new_candidate_host()?;
        pc.add_local_candidate(RTCIceCandidate::from(&candidate).to_json()?)?;
    }
    let answer = pc.create_answer(None)?;
    pc.set_local_description(std::time::Instant::now(), answer)?;
    let sdp = pc
        .local_description()
        .ok_or(rtc::shared::error::Error::ErrPeerConnLocalDescriptionNil)?
        .sdp;
    let fingerprint = sdp_attribute(&sdp, "fingerprint")
        .ok_or(Error::NoFingerprint)?
        .to_owned();
    let ufrag = sdp_attribute(&sdp, "ice-ufrag")
        .ok_or(rtc::shared::error::Error::ErrSessionDescriptionMissingIceUfrag)?
        .to_owned();
    Ok((pc, Answer { sdp, fingerprint }, ufrag))
}

fn sdp_attribute<'a>(sdp: &'a str, name: &str) -> Option<&'a str> {
    sdp.lines().find_map(|line| {
        line.trim()
            .strip_prefix("a=")?
            .strip_prefix(name)?
            .strip_prefix(':')
    })
}

/// One browser's data channel. Dropping it closes the link.
pub struct Link {
    slot: Arc<Slot>,
    inbound: mpsc::Receiver<Vec<u8>>,
    commands: mpsc::Sender<Command>,
}

enum Command {
    Send(Vec<u8>, oneshot::Sender<bool>),
    Route(oneshot::Sender<Option<Route>>),
}

impl Link {
    /// The next whole message, or `None` once the link has closed.
    pub async fn recv(&mut self) -> Option<Vec<u8>> {
        self.inbound.recv().await
    }

    /// Gives back the link's place in its client's limit, once the link is
    /// counted elsewhere (against its Access Client's own limit). The link
    /// stays open.
    pub fn release_slot(&self) {
        self.slot.release();
    }

    /// The route ICE selected, once the browser has connected.
    pub async fn route(&self) -> Option<Route> {
        let (reply, route) = oneshot::channel();
        self.commands.send(Command::Route(reply)).await.ok()?;
        route.await.ok()?
    }

    /// Sends one whole message, waiting for the browser's channel to open.
    pub async fn send(&self, message: &[u8]) -> Result<(), Error> {
        let (reply, sent) = oneshot::channel();
        self.commands
            .send(Command::Send(message.to_vec(), reply))
            .await
            .map_err(|_| Error::Closed)?;
        match sent.await {
            Ok(true) => Ok(()),
            _ => Err(Error::Closed),
        }
    }
}

struct Driver {
    pc: RTCPeerConnection,
    mux: Arc<Mux>,
    endpoint: watch::Receiver<()>,
    _registration: Registration,
    slot: Arc<Slot>,
    packets: mpsc::Receiver<Packet>,
    commands: mpsc::Receiver<Command>,
    inbound: mpsc::Sender<Vec<u8>>,
    channel: Option<rtc::data_channel::RTCDataChannelId>,
    connect_timeout: Duration,
    idle_timeout: Duration,
    max_message_bytes: usize,
}

async fn drive(mut driver: Driver) {
    driver.serve().await;
    if let Some(mut channel) = driver.channel.and_then(|id| driver.pc.data_channel(id)) {
        let _ = channel.close();
    }
    driver.flush().await;
    let _ = driver.pc.close();
    driver.flush().await;
    driver.slot.release();
}

impl Driver {
    async fn serve(&mut self) {
        let mut deadline = Instant::now() + self.connect_timeout;
        let mut waiting: Vec<(Vec<u8>, oneshot::Sender<bool>)> = Vec::new();
        let mut reassembler = Reassembler::new(self.max_message_bytes);
        // A whole message the reader has no room for yet. While one waits,
        // the channel is read no further, but timers and commands still run.
        let mut held: Option<Vec<u8>> = None;
        loop {
            self.flush().await;
            while let Some(event) = self.pc.poll_event() {
                match event {
                    RTCPeerConnectionEvent::OnConnectionStateChangeEvent(
                        RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed,
                    ) => return,
                    RTCPeerConnectionEvent::OnDataChannel(RTCDataChannelEvent::OnOpen(id)) => {
                        if self.channel.is_some() {
                            if let Some(mut extra) = self.pc.data_channel(id) {
                                let _ = extra.close();
                            }
                            continue;
                        }
                        self.channel = Some(id);
                        deadline = Instant::now() + self.idle_timeout;
                        for (message, reply) in std::mem::take(&mut waiting) {
                            let _ = reply.send(self.send(&message));
                        }
                    }
                    RTCPeerConnectionEvent::OnDataChannel(RTCDataChannelEvent::OnClose(id))
                        if self.channel == Some(id) =>
                    {
                        return;
                    }
                    _ => {}
                }
            }
            while held.is_none() {
                let Some(read) = self.pc.poll_read() else {
                    break;
                };
                let RTCMessage::DataChannelMessage(id, message) = read.message else {
                    continue;
                };
                if self.channel != Some(id) {
                    continue;
                }
                deadline = Instant::now() + self.idle_timeout;
                match reassembler.push(&message.data) {
                    Ok(Some(whole)) => match self.inbound.try_send(whole) {
                        Ok(()) => {}
                        Err(mpsc::error::TrySendError::Full(whole)) => held = Some(whole),
                        Err(mpsc::error::TrySendError::Closed(_)) => return,
                    },
                    Ok(None) => {}
                    Err(_) => return,
                }
            }

            let wake = self.pc.poll_timeout().map(Instant::from_std);
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => return,
                _ = self.endpoint.changed() => return,
                room = self.inbound.clone().reserve_owned(), if held.is_some() => {
                    let (Ok(room), Some(whole)) = (room, held.take()) else { return };
                    room.send(whole);
                }
                _ = tokio::time::sleep_until(wake.unwrap_or(deadline)), if wake.is_some() => {
                    let _ = self.pc.handle_timeout(std::time::Instant::now());
                }
                packet = self.packets.recv() => {
                    let Some(packet) = packet else { return };
                    let _ = self.pc.handle_read(TaggedBytesMut {
                        now: std::time::Instant::now(),
                        transport: TransportContext {
                            local_addr: packet.local,
                            peer_addr: packet.peer,
                            ecn: None,
                            transport_protocol: TransportProtocol::UDP,
                        },
                        message: packet.data,
                    });
                }
                command = self.commands.recv() => match command {
                    None => return,
                    Some(Command::Send(message, reply)) => {
                        if self.channel.is_some() {
                            let _ = reply.send(self.send(&message));
                        } else {
                            waiting.push((message, reply));
                        }
                    }
                    Some(Command::Route(reply)) => {
                        let _ = reply.send(self.route());
                    }
                },
            }
        }
    }

    fn send(&mut self, message: &[u8]) -> bool {
        let Some(id) = self.channel else {
            return false;
        };
        frame::split(message).into_iter().all(|frame| {
            self.pc
                .data_channel(id)
                .is_some_and(|mut channel| channel.send(std::time::Instant::now(), frame).is_ok())
        })
    }

    fn route(&self) -> Option<Route> {
        let pair = self
            .pc
            .sctp()?
            .transport()
            .ice_transport()
            .get_selected_candidate_pair()?;
        Route::from_pair(pair.local(), pair.remote())
    }

    async fn flush(&mut self) {
        while let Some(write) = self.pc.poll_write() {
            self.mux
                .send(
                    write.transport.local_addr,
                    write.transport.peer_addr,
                    &write.message,
                )
                .await;
        }
    }
}
