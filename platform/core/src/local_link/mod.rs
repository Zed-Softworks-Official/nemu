//! Local links (ADR-0044): the app's WebSocket and the browser's WebRTC data
//! channel. Each carries the messages of [`nemu_relay::link`] to the sealed
//! handler as Local link requests, which prove Presence. A link counts only
//! inside the Home network ([`nemu_local_link::same_home_network`]): a link
//! whose message arrives from outside it is closed unanswered, so its client
//! falls back to the Relay.

mod webrtc;
mod ws;

use std::sync::Arc;

use tokio::sync::{Semaphore, mpsc};

use nemu_relay::RelayState;
use nemu_relay::link::{handle_link_message, push_message};

#[cfg(test)]
pub(crate) use webrtc::OfferRefused;
pub use webrtc::{LocalLinks, endpoint_config};
pub use ws::routes;

/// Requests one link may have in flight. Past this the link is read no
/// further until one finishes. Replies queue unbounded, so a finished
/// request never waits on the link it is answering.
const IN_FLIGHT_PER_LINK: usize = 8;

/// One Local link, whatever carries it.
trait Carrier: Send {
    /// The next whole message, or `None` once the link has closed.
    fn recv(&mut self) -> impl Future<Output = Option<Vec<u8>>> + Send;
    fn send(&mut self, message: Vec<u8>) -> impl Future<Output = Result<(), ()>> + Send;
    /// Whether a message arriving now came from the Home network; otherwise
    /// the link is closed.
    fn on_home_network(&self) -> impl Future<Output = bool> + Send;
    /// The link now carries an Access Client's requests, and counts against
    /// that Access Client's limit instead of whatever limited it before.
    fn claimed(&mut self) {}
}

/// Serves one link until it closes. Requests run concurrently, and each
/// reply goes back on the link it came from. Pushes for Access Clients
/// whose pushes go down this link are sent as they arrive.
async fn serve(relay: RelayState, mut carrier: impl Carrier) {
    let (link, mut pushes) = relay.open_links.open();
    let in_flight = Arc::new(Semaphore::new(IN_FLIGHT_PER_LINK));
    let mut claimed = false;
    let (replies_tx, mut replies) = mpsc::unbounded_channel::<Vec<u8>>();
    loop {
        tokio::select! {
            message = carrier.recv() => {
                let Some(message) = message else { return };
                if !carrier.on_home_network().await {
                    return;
                }
                let Ok(permit) = in_flight.clone().acquire_owned().await else { return };
                let relay = relay.clone();
                let replies_tx = replies_tx.clone();
                tokio::spawn(async move {
                    let reply = handle_link_message(&relay, link, &message);
                    if let Some(reply) = reply.await {
                        let _ = replies_tx.send(reply);
                    }
                    drop(permit);
                });
            }
            Some(reply) = replies.recv() => {
                if !claimed && relay.open_links.is_claimed(link) {
                    claimed = true;
                    carrier.claimed();
                }
                if carrier.send(reply).await.is_err() {
                    return;
                }
            }
            push = pushes.recv() => {
                let Some(push) = push else { return };
                let Some(message) = push_message(push) else { continue };
                if carrier.send(message).await.is_err() {
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A link whose messages come from `home_network` or not, recording what
    /// Core sends back.
    struct FakeCarrier {
        inbox: mpsc::UnboundedReceiver<Vec<u8>>,
        sent: mpsc::UnboundedSender<Vec<u8>>,
        home_network: bool,
    }

    impl Carrier for FakeCarrier {
        async fn recv(&mut self) -> Option<Vec<u8>> {
            self.inbox.recv().await
        }

        async fn send(&mut self, message: Vec<u8>) -> Result<(), ()> {
            self.sent.send(message).map_err(|_| ())
        }

        fn on_home_network(&self) -> impl Future<Output = bool> + Send {
            std::future::ready(self.home_network)
        }
    }

    #[tokio::test]
    async fn a_link_off_the_home_network_is_closed_unanswered_so_the_client_falls_back() {
        let relay = RelayState::new(
            nemu_home::test_support::home(nemu_db::unreachable_pool(), "nemu_test"),
            None,
        );
        let (to_core, inbox) = mpsc::unbounded_channel();
        let (sent, mut from_core) = mpsc::unbounded_channel();
        to_core
            .send(br#"{"type":"handshake","message":{"type":"startPairing"}}"#.to_vec())
            .unwrap();
        let carrier = FakeCarrier {
            inbox,
            sent,
            home_network: false,
        };

        tokio::time::timeout(Duration::from_secs(5), serve(relay, carrier))
            .await
            .expect("Core closes the link");
        assert!(from_core.try_recv().is_err(), "nothing was answered");
    }
}
