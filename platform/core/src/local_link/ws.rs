//! The app's Local link: a plain WebSocket at `ws://<address>:6368/link`
//! that carries sealed envelopes and handshake messages only. A connection
//! from outside the Home network is refused before the upgrade, so the app
//! falls back to the Relay.

use std::time::Duration;

use axum::Extension;
use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use super::{Carrier, serve};
use crate::listen::Peers;
use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;

/// The largest message the app may send, as for a browser's data channel.
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
/// A WebSocket that sends nothing for this long is closed, as a browser's
/// data channel is.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// The WebSocket route, merged into Core's HTTP server.
pub fn routes(relay: RelayState) -> Router {
    Router::new().route("/link", get(upgrade)).with_state(relay)
}

async fn upgrade(
    State(relay): State<RelayState>,
    Extension(peers): Extension<Peers>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !nemu_local_link::same_home_network(peers.local.ip(), peers.peer.ip()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade
        .max_message_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| serve(relay, WsCarrier { socket }))
}

struct WsCarrier {
    socket: WebSocket,
}

impl Carrier for WsCarrier {
    async fn recv(&mut self) -> Option<Vec<u8>> {
        loop {
            let next = tokio::time::timeout(IDLE_TIMEOUT, self.socket.recv());
            match next.await.ok()?? {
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

    fn on_home_network(&self) -> impl Future<Output = bool> + Send {
        std::future::ready(true)
    }
}
