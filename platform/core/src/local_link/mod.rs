//! Local links (ADR-0044): the app's WebSocket and the browser's WebRTC data
//! channel. Each carries the messages of [`nemu_relay::link`] to the sealed
//! handler as Local link requests, which prove Presence. A link counts only
//! inside the Home network ([`nemu_local_link::same_home_network`]): a link
//! whose message arrives from outside it is closed unanswered, so its client
//! falls back to the Relay.

mod webrtc;
mod ws;

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Semaphore, mpsc};
use tokio::time::{Instant, sleep_until, timeout};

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
/// A link its client sends nothing on for this long is closed. Only the
/// client's messages move it: Core's replies and pushes do not.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// A message the link has not taken in this long closes it, as to a peer
/// that stopped reading.
const SEND_TIMEOUT: Duration = Duration::from_secs(30);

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
    let mut idle = Instant::now() + IDLE_TIMEOUT;
    loop {
        tokio::select! {
            () = sleep_until(idle) => return,
            message = carrier.recv() => {
                let Some(message) = message else { return };
                idle = Instant::now() + IDLE_TIMEOUT;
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
                if !sent(&mut carrier, reply).await {
                    return;
                }
            }
            push = pushes.recv() => {
                let Some(push) = push else { return };
                let Some(message) = push_message(push) else { continue };
                if !sent(&mut carrier, message).await {
                    return;
                }
            }
        }
    }
}

/// Whether the link took `message` within [`SEND_TIMEOUT`].
async fn sent(carrier: &mut impl Carrier, message: Vec<u8>) -> bool {
    matches!(
        timeout(SEND_TIMEOUT, carrier.send(message)).await,
        Ok(Ok(()))
    )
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
        /// Sends never finish, as to a peer that stopped reading.
        stalled: bool,
    }

    impl Carrier for FakeCarrier {
        async fn recv(&mut self) -> Option<Vec<u8>> {
            self.inbox.recv().await
        }

        async fn send(&mut self, message: Vec<u8>) -> Result<(), ()> {
            if self.stalled {
                std::future::pending::<()>().await;
            }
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
            stalled: false,
        };

        tokio::time::timeout(Duration::from_secs(5), serve(relay, carrier))
            .await
            .expect("Core closes the link");
        assert!(from_core.try_recv().is_err(), "nothing was answered");
    }

    fn relay() -> RelayState {
        RelayState::new(
            nemu_home::test_support::home(nemu_db::unreachable_pool(), "nemu_test"),
            None,
        )
    }

    /// A message Core answers without a database: an unknown handshake.
    const ANSWERED: &[u8] = br#"{"type":"handshake","message":{"type":"nope"}}"#;

    #[tokio::test(start_paused = true)]
    async fn a_link_that_sends_nothing_is_closed_at_its_idle_deadline_whatever_core_sends() {
        let (to_core, inbox) = mpsc::unbounded_channel();
        let (sent, mut from_core) = mpsc::unbounded_channel();
        let carrier = FakeCarrier {
            inbox,
            sent,
            home_network: true,
            stalled: false,
        };
        let served = tokio::spawn(serve(relay(), carrier));
        to_core.send(ANSWERED.to_vec()).unwrap();
        from_core.recv().await.expect("Core answers");

        tokio::time::sleep(IDLE_TIMEOUT - Duration::from_secs(1)).await;
        assert!(!served.is_finished(), "open until its idle deadline");
        tokio::time::sleep(Duration::from_secs(2)).await;
        tokio::task::yield_now().await;
        assert!(served.is_finished(), "closed at its idle deadline");
    }

    #[tokio::test(start_paused = true)]
    async fn a_link_whose_peer_stops_reading_is_closed() {
        let (to_core, inbox) = mpsc::unbounded_channel();
        let (sent, _from_core) = mpsc::unbounded_channel();
        let carrier = FakeCarrier {
            inbox,
            sent,
            home_network: true,
            stalled: true,
        };
        let served = tokio::spawn(serve(relay(), carrier));
        to_core.send(ANSWERED.to_vec()).unwrap();

        tokio::time::sleep(SEND_TIMEOUT + Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert!(
            served.is_finished(),
            "a send that never finishes closes the link"
        );
        drop(to_core);
    }
}
