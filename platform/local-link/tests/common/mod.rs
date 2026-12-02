#![allow(dead_code)]

use std::sync::Arc;
use std::time::Duration;

use bytes::BytesMut;
use nemu_local_link::{Endpoint, EndpointConfig};
use tokio::sync::{mpsc, oneshot};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCSessionDescription,
};

pub(crate) const WAIT: Duration = Duration::from_secs(15);
const LAST: u8 = 1;
const MORE: u8 = 0;
const CHUNK_PAYLOAD: usize = 64 * 1024 - 1;

pub(crate) fn loopback_endpoint() -> Endpoint {
    loopback_endpoint_with(EndpointConfig::default())
}

pub(crate) fn loopback_endpoint_with(config: EndpointConfig) -> Endpoint {
    Endpoint::new(EndpointConfig {
        bind: vec!["127.0.0.1:0".parse().unwrap()],
        ..config
    })
}

/// A webrtc-rs peer that offers the way the dashboard does, and frames
/// messages by hand from the documented wire format.
pub(crate) struct Browser {
    pc: Arc<dyn PeerConnection>,
    channel: Arc<dyn DataChannel>,
    opened: Option<oneshot::Receiver<()>>,
    messages: mpsc::UnboundedReceiver<Vec<u8>>,
    pub offer: String,
}

struct Gathered(std::sync::Mutex<Option<oneshot::Sender<()>>>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Gathered {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete
            && let Some(done) = self.0.lock().unwrap().take()
        {
            let _ = done.send(());
        }
    }
}

impl Browser {
    pub(crate) async fn offer() -> Self {
        let (gathered, gathering) = oneshot::channel();
        let pc: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_handler(Arc::new(Gathered(std::sync::Mutex::new(Some(gathered)))))
                .with_udp_addrs(vec!["127.0.0.1:0".to_string()])
                .build()
                .await
                .unwrap(),
        );
        let channel = pc.create_data_channel("nemu", None).await.unwrap();
        let (opened_tx, opened) = oneshot::channel();
        let (messages_tx, messages) = mpsc::unbounded_channel();
        tokio::spawn(read_frames(channel.clone(), opened_tx, messages_tx));

        let offer = pc.create_offer(None).await.unwrap();
        pc.set_local_description(offer).await.unwrap();
        tokio::time::timeout(WAIT, gathering)
            .await
            .unwrap()
            .unwrap();
        let offer = pc.local_description().await.unwrap().sdp;
        Self {
            pc,
            channel,
            opened: Some(opened),
            messages,
            offer,
        }
    }

    /// The offer with each candidate's address replaced by an mDNS `.local`
    /// name, the way browsers hide their local address.
    pub(crate) fn offer_hiding_addresses(&self) -> String {
        self.offer
            .lines()
            .map(|line| {
                if line.starts_with("a=candidate:") {
                    line.replace("127.0.0.1", "1f0e6c2a-7d3b-4c55-9a1e-2b8f3d4c5e6f.local")
                } else {
                    line.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join("\r\n")
            + "\r\n"
    }

    pub(crate) async fn accept_answer(&mut self, answer_sdp: &str) {
        let answer = RTCSessionDescription::answer(answer_sdp.to_owned()).unwrap();
        self.pc.set_remote_description(answer).await.unwrap();
        if let Some(opened) = self.opened.take() {
            tokio::time::timeout(WAIT, opened).await.unwrap().unwrap();
        }
    }

    pub(crate) async fn send(&self, message: &[u8]) {
        let mut chunks = message.chunks(CHUNK_PAYLOAD).peekable();
        if chunks.peek().is_none() {
            self.channel
                .send(BytesMut::from(&[LAST][..]))
                .await
                .unwrap();
        }
        while let Some(chunk) = chunks.next() {
            let mut frame = BytesMut::with_capacity(chunk.len() + 1);
            frame.extend_from_slice(&[if chunks.peek().is_some() { MORE } else { LAST }]);
            frame.extend_from_slice(chunk);
            self.channel.send(frame).await.unwrap();
        }
    }

    pub(crate) async fn recv(&mut self) -> Vec<u8> {
        tokio::time::timeout(WAIT, self.messages.recv())
            .await
            .expect("no message from the endpoint")
            .expect("the browser's channel closed")
    }

    pub(crate) async fn closed(&mut self) -> bool {
        matches!(
            tokio::time::timeout(WAIT, self.messages.recv()).await,
            Ok(None)
        )
    }

    pub(crate) async fn close(&self) {
        let _ = self.pc.close().await;
    }
}

async fn read_frames(
    channel: Arc<dyn DataChannel>,
    opened: oneshot::Sender<()>,
    messages: mpsc::UnboundedSender<Vec<u8>>,
) {
    let mut opened = Some(opened);
    let mut partial = Vec::new();
    while let Some(event) = channel.poll().await {
        match event {
            DataChannelEvent::OnOpen => {
                if let Some(opened) = opened.take() {
                    let _ = opened.send(());
                }
            }
            DataChannelEvent::OnMessage(frame) => {
                assert!(frame.data.len() <= 64 * 1024, "a chunk over 64 KB");
                let (flag, payload) = frame.data.split_first().unwrap();
                partial.extend_from_slice(payload);
                if *flag == LAST {
                    let _ = messages.send(std::mem::take(&mut partial));
                }
            }
            DataChannelEvent::OnClose => break,
            _ => {}
        }
    }
}

/// A UDP port on loopback that nothing was bound to a moment ago.
pub(crate) fn free_udp_port() -> u16 {
    std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

pub(crate) fn sdp_attribute<'a>(sdp: &'a str, name: &str) -> &'a str {
    sdp.lines()
        .find_map(|line| line.trim().strip_prefix(&format!("a={name}:")))
        .unwrap_or_else(|| panic!("no a={name} in {sdp}"))
}
