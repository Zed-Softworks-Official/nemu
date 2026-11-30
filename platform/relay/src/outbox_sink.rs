//! The Convex [`Sink`] for the signed-projection outboxes
//! ([`nemu_home::pairing::outbox`]).

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::json;

use nemu_home::pairing::outbox::{PublishOutcome, Sink};

use crate::registration::ControllerSessions;

/// Publishes to a Convex endpoint over HTTP with the Controller session, as
/// `{ signed }`. Convex checks the signature against the Controller public
/// key it registered.
pub(crate) struct HttpSink {
    client: reqwest::Client,
    url: String,
    convex: Arc<ControllerSessions>,
}

impl HttpSink {
    pub(crate) fn new(site_url: &str, path: &str, convex: Arc<ControllerSessions>) -> Self {
        Self {
            client: reqwest::Client::new(),
            url: format!("{}{path}", site_url.trim_end_matches('/')),
            convex,
        }
    }
}

#[derive(Deserialize)]
struct PublishReply {
    outcome: PublishOutcome,
}

impl<Signed: Serialize + Sync> Sink<Signed> for HttpSink {
    async fn publish(&self, signed: &Signed) -> Result<PublishOutcome, String> {
        let response = self
            .convex
            .post(&self.client, &self.url, &json!({ "signed": signed }))
            .await
            .map_err(|e| format!("publish {e}"))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("publish failed ({status})"));
        }
        response
            .json::<PublishReply>()
            .await
            .map(|reply| reply.outcome)
            .map_err(|_| "publish reply unreadable".to_string())
    }
}
