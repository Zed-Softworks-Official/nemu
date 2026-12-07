
use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::handler::{LocalLinkId, RequestPath, handle_handshake, handle_sealed_request};
use crate::state::RelayState;
use nemu_home::relay_crypto::envelope::{SealedPush, SealedRequest, SealedResponse};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Inbound {
    Request {
        sealed: SealedRequest,
    },
    Handshake {
        message: JsonValue,
    },
    Keepalive,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Outbound {
    Response { sealed: SealedResponse },
    Handshake { message: JsonValue },
    Push { sealed: SealedPush },
}

pub async fn handle_link_message(
    state: &RelayState,
    link: LocalLinkId,
    message: &[u8],
) -> Option<Vec<u8>> {
    let path = RequestPath::LocalLink(link);
    let reply = match serde_json::from_slice::<Inbound>(message).ok()? {
        Inbound::Request { sealed } => Outbound::Response {
            sealed: handle_sealed_request(state, path, &sealed).await?,
        },
        Inbound::Handshake { message } => Outbound::Handshake {
            message: handle_handshake(state, path, message.to_string().as_bytes()).await,
        },
        Inbound::Keepalive => return None,
    };
    serde_json::to_vec(&reply).ok()
}

pub fn push_message(push: SealedPush) -> Option<Vec<u8>> {
    serde_json::to_vec(&Outbound::Push { sealed: push }).ok()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOffer {
    pub setup_id: String,
    pub offer: String,
    pub account_id: String,
    #[serde(default)]
    pub account_email: Option<String>,
}

pub trait LinkOffers: Send + Sync {
    fn answer<'a>(
        &'a self,
        offer: &'a LinkOffer,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_keepalive_is_a_link_message_of_its_own() {
        let keepalive = serde_json::from_slice::<Inbound>(br#"{"type":"keepalive"}"#);
        assert!(matches!(keepalive, Ok(Inbound::Keepalive)));
    }
}
