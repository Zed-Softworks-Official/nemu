//! The browser's Local link: a WebRTC data channel on Core's endpoint,
//! answered from the Convex setup mailbox with a signed answer.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use tracing::warn;

use super::{Carrier, serve};
use nemu_home::relay_crypto::local_link_answer::{SignedAnswer, sign_answer};
use nemu_local_link::{ClientKey, Endpoint, EndpointConfig, Link};
use nemu_relay::RelayState;
use nemu_relay::handler::RequestPath;
use nemu_relay::link::{LinkOffer, LinkOffers};

/// Core's endpoint settings. The UDP port (6368) goes here once the
/// endpoint shares one port across links.
pub fn endpoint_config() -> EndpointConfig {
    EndpointConfig::default()
}

/// Answers browsers' offers and serves the links they open.
pub struct LocalLinks {
    relay: RelayState,
    endpoint: Endpoint,
    idle_timeout: Duration,
}

impl LocalLinks {
    pub fn new(relay: RelayState, config: EndpointConfig) -> Self {
        Self {
            relay,
            idle_timeout: config.idle_timeout,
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
            &identity.controller_id,
            &offer.offer,
            &answer.sdp,
            &answer.fingerprint,
        );
        tokio::spawn(serve(
            self.relay.clone(),
            LinkCarrier(link),
            self.idle_timeout,
        ));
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

    async fn path(&self) -> RequestPath {
        match self.0.route().await {
            Some(route) if route.is_lan_host_route() => RequestPath::LocalLink,
            _ => RequestPath::Relay,
        }
    }
}
