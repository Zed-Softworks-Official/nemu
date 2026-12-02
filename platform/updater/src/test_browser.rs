//! A webrtc-rs browser for the Updater link tests, framing messages by hand
//! from the documented wire format (`nemu-local-link`'s frame.rs).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::BytesMut;
use tokio::sync::{mpsc, oneshot};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCSessionDescription,
};

pub const WAIT: Duration = Duration::from_secs(15);
const LAST: u8 = 1;

pub struct Browser {
    pc: Arc<dyn PeerConnection>,
    channel: Arc<dyn DataChannel>,
    opened: Option<oneshot::Receiver<()>>,
    messages: mpsc::UnboundedReceiver<Vec<u8>>,
    pub offer: String,
}

struct Gathered(Mutex<Option<oneshot::Sender<()>>>);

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
    pub async fn offer() -> Self {
        let (gathered, gathering) = oneshot::channel();
        let pc: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_handler(Arc::new(Gathered(Mutex::new(Some(gathered)))))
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

    /// Whether the data channel opens within `within` of taking `answer`.
    pub async fn opens_with(&mut self, answer: &str, within: Duration) -> bool {
        let answer = RTCSessionDescription::answer(answer.to_owned()).unwrap();
        self.pc.set_remote_description(answer).await.unwrap();
        let opened = self.opened.take().expect("an answer is taken once");
        matches!(tokio::time::timeout(within, opened).await, Ok(Ok(())))
    }

    pub async fn send(&self, message: &[u8]) {
        let mut frame = BytesMut::with_capacity(message.len() + 1);
        frame.extend_from_slice(&[LAST]);
        frame.extend_from_slice(message);
        self.channel.send(frame).await.unwrap();
    }

    pub async fn recv(&mut self) -> Vec<u8> {
        tokio::time::timeout(WAIT, self.messages.recv())
            .await
            .expect("no message from the Updater")
            .expect("the browser's channel closed")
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
