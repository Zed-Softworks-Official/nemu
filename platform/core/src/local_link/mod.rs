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
use std::time::Duration;

use tokio::sync::{Semaphore, mpsc};

use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;
use nemu_relay::link::handle_link_message;

pub use webrtc::{LocalLinks, endpoint_config};
pub use ws::routes;

/// A link that receives nothing for this long is closed. Matches the WebRTC
/// endpoint's default.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Requests one link may have in flight. Past this the link is read no
/// further until one finishes.
const IN_FLIGHT_PER_LINK: usize = 8;

/// One Local link, whatever carries it.
trait Carrier: Send {
    /// The next whole message, or `None` once the link has closed.
    fn recv(&mut self) -> impl Future<Output = Option<Vec<u8>>> + Send;
    fn send(&mut self, message: Vec<u8>) -> impl Future<Output = Result<(), ()>> + Send;
    /// The path a message arriving now came over.
    fn path(&self) -> impl Future<Output = RequestPath> + Send;
}

/// Serves one link until it closes or goes idle. Requests run concurrently,
/// and each reply goes back on the link it came from.
async fn serve(relay: RelayState, mut carrier: impl Carrier, idle_timeout: Duration) {
    let in_flight = Arc::new(Semaphore::new(IN_FLIGHT_PER_LINK));
    let (replies_tx, mut replies) = mpsc::channel::<Vec<u8>>(IN_FLIGHT_PER_LINK);
    loop {
        tokio::select! {
            message = tokio::time::timeout(idle_timeout, carrier.recv()) => {
                let Ok(Some(message)) = message else { return };
                let Ok(permit) = in_flight.clone().acquire_owned().await else { return };
                let path = carrier.path().await;
                let relay = relay.clone();
                let replies_tx = replies_tx.clone();
                tokio::spawn(async move {
                    if let Some(reply) = handle_link_message(&relay, path, &message).await {
                        let _ = replies_tx.send(reply).await;
                    }
                    drop(permit);
                });
            }
            Some(reply) = replies.recv() => {
                if carrier.send(reply).await.is_err() {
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
