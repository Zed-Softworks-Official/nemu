//! The app's Local link: a plain WebSocket at `ws://<address>:6368/link`
//! that carries sealed envelopes and handshake messages only.

use std::net::SocketAddr;

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::response::Response;
use axum::routing::get;

use super::{Carrier, IDLE_TIMEOUT, is_home_network, serve};
use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;

/// The largest message the app may send, as for a browser's data channel.
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// The WebSocket route, merged into Core's HTTP server.
pub fn routes(relay: RelayState) -> Router {
    Router::new().route("/link", get(upgrade)).with_state(relay)
}

async fn upgrade(
    State(relay): State<RelayState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let path = if is_home_network(peer.ip()) {
        RequestPath::LocalLink
    } else {
        RequestPath::Relay
    };
    upgrade
        .max_message_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| serve(relay, WsCarrier { socket, path }, IDLE_TIMEOUT))
}

struct WsCarrier {
    socket: WebSocket,
    path: RequestPath,
}

impl Carrier for WsCarrier {
    async fn recv(&mut self) -> Option<Vec<u8>> {
        loop {
            match self.socket.recv().await? {
                Ok(Message::Text(text)) => return Some(text.as_bytes().to_vec()),
                Ok(Message::Binary(bytes)) => return Some(bytes.to_vec()),
                Ok(Message::Ping(_) | Message::Pong(_)) => {}
                Ok(Message::Close(_)) | Err(_) => return None,
            }
        }
    }

    async fn send(&mut self, message: Vec<u8>) -> Result<(), ()> {
        let text = String::from_utf8(message).map_err(|_| ())?;
        self.socket
            .send(Message::Text(text.into()))
            .await
            .map_err(|_| ())
    }

    fn path(&self) -> impl Future<Output = RequestPath> + Send {
        std::future::ready(self.path)
    }
}
