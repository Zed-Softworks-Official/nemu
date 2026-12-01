//! Local links (ADR-0044): the app's WebSocket and the browser's WebRTC data
//! channel. Each carries the messages of [`nemu_relay::link`] to the sealed
//! handler, tagged with the path that proves Presence: a WebSocket from a
//! Home network address, or a data channel on a route between Home network
//! host addresses, is a Local link. Anything else is handled as if it came
//! over the Relay.

mod webrtc;
mod ws;

use std::net::IpAddr;
use std::sync::Arc;

use tokio::sync::{Semaphore, mpsc};

use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;
use nemu_relay::link::{handle_link_message, push_message};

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
    /// Whether a message arriving now came from the Home network, which
    /// makes this a Local link; otherwise it counts as a Relay request.
    fn on_home_network(&self) -> impl Future<Output = bool> + Send;
}

/// Serves one link until it closes. Requests run concurrently, and each
/// reply goes back on the link it came from. Pushes for Access Clients
/// whose pushes go down this link are sent as they arrive.
async fn serve(relay: RelayState, mut carrier: impl Carrier) {
    let (link, mut pushes) = relay.open_links.open();
    let in_flight = Arc::new(Semaphore::new(IN_FLIGHT_PER_LINK));
    let (replies_tx, mut replies) = mpsc::unbounded_channel::<Vec<u8>>();
    loop {
        tokio::select! {
            message = carrier.recv() => {
                let Some(message) = message else { return };
                let Ok(permit) = in_flight.clone().acquire_owned().await else { return };
                let path = if carrier.on_home_network().await {
                    RequestPath::LocalLink(link)
                } else {
                    RequestPath::Relay
                };
                let relay = relay.clone();
                let replies_tx = replies_tx.clone();
                tokio::spawn(async move {
                    if let Some(reply) = handle_link_message(&relay, path, &message).await {
                        let _ = replies_tx.send(reply);
                    }
                    drop(permit);
                });
            }
            Some(reply) = replies.recv() => {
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

/// Whether a peer address is on the Home network: private or link-local
/// IPv4, IPv6 link-local or unique local, or loopback.
fn is_home_network(address: IpAddr) -> bool {
    match address.to_canonical() {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local() || v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unicast_link_local() || v6.is_unique_local(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_home_network_peers_count_as_local() {
        for local in [
            "192.168.1.20",
            "10.0.0.5",
            "172.16.4.1",
            "169.254.10.1",
            "127.0.0.1",
            "::1",
            "fe80::1",
            "fd12:3456::1",
            "::ffff:192.168.1.20",
        ] {
            assert!(is_home_network(local.parse().unwrap()), "{local}");
        }
        for remote in ["8.8.8.8", "100.64.0.1", "2001:db8::1", "::ffff:8.8.8.8"] {
            assert!(!is_home_network(remote.parse().unwrap()), "{remote}");
        }
    }
}
