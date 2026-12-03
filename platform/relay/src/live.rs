//! Convex's live functions on one cloud link: the subscriptions the Relay
//! loop reads and the mutations it answers with, in JSON. [`ConvexLive`]
//! runs them over the Convex client's WebSocket; a fake Convex can serve
//! them itself.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use convex::{AuthenticationToken, ConvexClient, FunctionResult, Value};
use futures_util::{Stream, StreamExt};
use serde_json::Value as JsonValue;
use tracing::info;

use crate::registration::ControllerSessions;

/// A subscription's results, one per change.
pub type Listing = Pin<Box<dyn Stream<Item = Result<JsonValue, String>> + Send>>;

pub type LiveFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Connects to a Convex deployment's live functions.
pub trait Live: Send + Sync {
    /// A connection that authenticates with `sessions`' Controller session.
    fn connect<'a>(
        &'a self,
        sessions: &'a Arc<ControllerSessions>,
    ) -> LiveFuture<'a, Arc<dyn LiveConnection>>;
}

/// One live connection to a Convex deployment.
pub trait LiveConnection: Send + Sync {
    fn subscribe<'a>(&'a self, query: &'static str) -> LiveFuture<'a, Listing>;

    /// Runs mutation `name` with the fields of the JSON object `args`.
    fn mutation<'a>(&'a self, name: &'static str, args: JsonValue) -> LiveFuture<'a, ()>;
}

/// The live functions of the Convex deployment at a cloud URL.
pub struct ConvexLive {
    cloud_url: String,
}

impl ConvexLive {
    pub fn new(cloud_url: &str) -> Self {
        Self {
            cloud_url: cloud_url.to_string(),
        }
    }
}

impl Live for ConvexLive {
    fn connect<'a>(
        &'a self,
        sessions: &'a Arc<ControllerSessions>,
    ) -> LiveFuture<'a, Arc<dyn LiveConnection>> {
        Box::pin(async move {
            info!(cloud_url = %self.cloud_url, "connecting the relay subscription");
            let mut client = ConvexClient::new(&self.cloud_url)
                .await
                .map_err(|e| format!("convex client connect failed: {e}"))?;
            let sessions = sessions.clone();
            let fetcher: convex::AuthTokenFetcher = Box::new(move |force_refresh: bool| {
                let sessions = sessions.clone();
                Box::pin(async move {
                    if force_refresh {
                        sessions.invalidate().await;
                    }
                    let token = sessions.token().await.map_err(anyhow::Error::msg)?;
                    Ok(AuthenticationToken::User(token))
                })
            });
            client.set_auth_callback(Some(fetcher)).await;
            Ok(Arc::new(ConvexConnection(client)) as Arc<dyn LiveConnection>)
        })
    }
}

struct ConvexConnection(ConvexClient);

impl LiveConnection for ConvexConnection {
    fn subscribe<'a>(&'a self, query: &'static str) -> LiveFuture<'a, Listing> {
        Box::pin(async move {
            let results = self
                .0
                .clone()
                .subscribe(query, BTreeMap::new())
                .await
                .map_err(|e| format!("subscribe {query} failed: {e}"))?;
            Ok(Box::pin(results.map(json_result)) as Listing)
        })
    }

    fn mutation<'a>(&'a self, name: &'static str, args: JsonValue) -> LiveFuture<'a, ()> {
        Box::pin(async move {
            let JsonValue::Object(fields) = args else {
                return Err(format!("{name} arguments are not an object"));
            };
            let args = fields
                .into_iter()
                .map(|(field, value)| Ok((field, Value::try_from(value)?)))
                .collect::<anyhow::Result<BTreeMap<_, _>>>()
                .map_err(|e| format!("{name} arguments encode failed: {e}"))?;
            let result = self
                .0
                .clone()
                .mutation(name, args)
                .await
                .map_err(|e| format!("{name} failed: {e}"))?;
            json_result(result).map(drop)
        })
    }
}

fn json_result(result: FunctionResult) -> Result<JsonValue, String> {
    match result {
        FunctionResult::Value(value) => Ok(value.export()),
        FunctionResult::ErrorMessage(message) => Err(message),
        FunctionResult::ConvexError(err) => Err(err.message),
    }
}

/// A link with no live functions, such as a fake Convex over plain HTTP:
/// connecting fails at once, so the Relay loop reads its mailbox over HTTP.
#[cfg(feature = "test-support")]
pub(crate) struct NoLive;

#[cfg(feature = "test-support")]
impl Live for NoLive {
    fn connect<'a>(
        &'a self,
        _sessions: &'a Arc<ControllerSessions>,
    ) -> LiveFuture<'a, Arc<dyn LiveConnection>> {
        Box::pin(async { Err("this link has no live functions".to_string()) })
    }
}
