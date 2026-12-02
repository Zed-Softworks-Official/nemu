//! The browser's Local link: a WebRTC data channel on Core's endpoint,
//! answered from the Convex setup mailbox with a signed answer.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;

use tracing::warn;

use super::{Carrier, serve};

const LOCAL_LINK_PORT: u16 = 6368;
use nemu_home::relay_crypto::local_link_answer::{AnswerPeer, SignedAnswer, sign_answer};
use nemu_local_link::{ClientKey, Endpoint, EndpointConfig, Link};
use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;
use nemu_relay::link::{LinkOffer, LinkOffers};

/// Core's endpoint: every link shares UDP 6368, on every interface.
pub fn endpoint_config() -> EndpointConfig {
    EndpointConfig {
        bind: vec![
            SocketAddr::from(([0, 0, 0, 0], LOCAL_LINK_PORT)),
            SocketAddr::from(([0u16; 8], LOCAL_LINK_PORT)),
        ],
        max_links_per_client: nemu_relay::MAX_LINKS_PER_CLIENT,
        ..EndpointConfig::default()
    }
}

/// Answers browsers' offers and serves the links they open.
pub struct LocalLinks {
    relay: RelayState,
    endpoint: Endpoint,
}

impl LocalLinks {
    pub fn new(relay: RelayState, config: EndpointConfig) -> Self {
        Self {
            relay,
            endpoint: Endpoint::new(config),
        }
    }

    /// Answers `offer`, signed with the Controller identity key, and serves
    /// the link it opens.
    pub async fn answer_offer(
        &self,
        offer: &LinkOffer,
    ) -> Result<SignedAnswer, nemu_local_link::Error> {
        let (answer, link) = self
            .endpoint
            .accept(ClientKey::new(offer.account_id.clone()), &offer.offer)
            .await?;
        let identity = &self.relay.home.identity;
        let signed = sign_answer(
            &identity.keypair.signing_key,
            AnswerPeer::Core,
            &identity.controller_id,
            &offer.offer,
            &answer.sdp,
            &answer.fingerprint,
        );
        tokio::spawn(serve(self.relay.clone(), LinkCarrier(link)));
        Ok(signed)
    }
}

impl LinkOffers for LocalLinks {
    fn answer<'a>(
        &'a self,
        offer: &'a LinkOffer,
    ) -> Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>> {
        Box::pin(async move {
            match self.answer_offer(offer).await {
                Ok(signed) => serde_json::to_string(&signed).ok(),
                Err(error) => {
                    warn!(%error, "answering a Local link offer failed");
                    None
                }
            }
        })
    }
}

struct LinkCarrier(Link);

impl Carrier for LinkCarrier {
    async fn recv(&mut self) -> Option<Vec<u8>> {
        self.0.recv().await
    }

    async fn send(&mut self, message: Vec<u8>) -> Result<(), ()> {
        self.0.send(&message).await.map_err(|_| ())
    }

    fn claimed(&mut self) {
        // Before pairing, a browser's links count against its Account. Once
        // a link carries an Access Client's requests, `OpenLinks` counts it.
        self.0.release_slot();
    }

    async fn on_home_network(&self) -> bool {
        self.0
            .route()
            .await
            .is_some_and(|route| route.is_lan_host_route())
    }
}
