//! Messages on a Local link (ADR-0044): the WebSocket the app opens and the
//! WebRTC data channel the browser opens. Both carry the same JSON messages,
//! one per WebSocket message or data-channel message:
//!
//! - `{"type":"request","sealed":SealedRequest}`, answered with
//!   `{"type":"response","sealed":SealedResponse}` when the handler answers.
//! - `{"type":"handshake","message":{...}}`: a pairing handshake for a
//!   client with no Access grant yet, answered with
//!   `{"type":"handshake","message":{...}}`.
//! - `{"type":"push","sealed":SealedPush}`, sent by the Controller: a
//!   capability watch event or Service log line for an Access Client whose
//!   pushes go down this link.
//!
//! The carrier decides the [`RequestPath`]: a link proves Presence only from
//! the Home network, and a request on one that does not counts as a Relay
//! request. Anything else is dropped unanswered, like a malformed envelope.

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::handler::{LocalLinkId, RequestPath, handle_handshake, handle_link_request};
use crate::state::RelayState;
use nemu_home::relay_crypto::envelope::{SealedPush, SealedRequest, SealedResponse};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Inbound {
    Request { sealed: SealedRequest },
    Handshake { message: JsonValue },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Outbound {
    Response { sealed: SealedResponse },
    Handshake { message: JsonValue },
    Push { sealed: SealedPush },
}

/// Handles one message that arrived on Local link `link`. It counts as a
/// Local link request only `on_home_network`, and as a Relay request
/// otherwise. Returns the message to send back on the same link, if any.
pub async fn handle_link_message(
    state: &RelayState,
    link: LocalLinkId,
    on_home_network: bool,
    message: &[u8],
) -> Option<Vec<u8>> {
    let path = if on_home_network {
        RequestPath::LocalLink(link)
    } else {
        RequestPath::Relay
    };
    let reply = match serde_json::from_slice::<Inbound>(message).ok()? {
        Inbound::Request { sealed } => Outbound::Response {
            sealed: handle_link_request(state, link, path, &sealed).await?,
        },
        Inbound::Handshake { message } => Outbound::Handshake {
            message: handle_handshake(state, path, message.to_string().as_bytes()).await,
        },
    };
    serde_json::to_vec(&reply).ok()
}

/// The message that carries `push` down a Local link.
pub fn push_message(push: SealedPush) -> Option<Vec<u8>> {
    serde_json::to_vec(&Outbound::Push { sealed: push }).ok()
}

/// A browser's Local link offer from the Convex setup mailbox.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOffer {
    pub setup_id: String,
    pub offer: String,
    /// The poster's identity reference, which the per-client link limit is
    /// keyed on: a browser has no Access Client before it pairs.
    pub account_id: String,
}

/// Answers browser offers. Core's WebRTC endpoint implements it; the Relay
/// loop feeds it the offers it reads from Convex and posts the answers.
pub trait LinkOffers: Send + Sync {
    /// The signed answer to post, or `None` to leave the offer to expire.
    fn answer<'a>(
        &'a self,
        offer: &'a LinkOffer,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;
}
