//! Core's side of the Relay mailbox in Convex: it reads sealed requests for
//! this Controller (a `relay:pendingForMe` subscription, or the HTTP
//! fallback) and posts each sealed reply back, along with the sealed
//! capability pushes of [`crate::watches`]. Everything about a
//! request, from its checks to its reply, is [`crate::handler`]'s.
//!
//! On the same connection it reads browsers' Local link offers
//! (`setup:offersForMe`) and posts the answers [`LinkOffers`] signs. Offers
//! have no HTTP fallback: a browser waits only seconds for an answer before
//! it uses the Relay, so a 15-second poll would never answer in time.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use convex::{AuthenticationToken, ConvexClient, FunctionResult, Value};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{Value as JsonValue, json};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::handler::{RequestPath, handle_sealed_request};
use crate::link::{LinkOffer, LinkOffers};
use crate::registration::{ControllerSessions, convex_cloud_url};
use crate::state::RelayState;
use crate::watches::CapabilityPushes;
use nemu_home::relay_crypto::envelope::{SealedPush, SealedRequest};

/// HTTP fallback poll interval when the WebSocket client is unavailable.
const FALLBACK_POLL_INTERVAL_MS: u64 = 15_000;
const IDLE_BACKOFF_MS: u64 = 5_000;
const FALLBACK_ROUNDS_BEFORE_RETRY: u32 = 4;
/// Requests recently handled, so a stale subscription result that still
/// lists one does not hand it to the handler twice.
const RECENTLY_HANDLED: usize = 1024;
/// Sealed pushes waiting to be posted. Past this a Relay push is dropped,
/// and its watch's next push skips a counter.
pub(crate) const PUSH_QUEUE: usize = 256;

enum RespondVia<'a> {
    Convex(&'a mut ConvexClient),
    Http { site_url: &'a str },
}

/// Starts push delivery, then runs the Relay loop. Pushes reach open Local
/// links whether or not Convex is configured or reachable (ADR-0003); the
/// Relay is only one of their paths. `offers` answers browsers' Local link
/// offers; with `None` they are left to expire.
pub fn spawn_relay_loop(state: RelayState, offers: Option<Arc<dyn LinkOffers>>) {
    let (relay_pushes, sealed) = mpsc::channel::<SealedPush>(PUSH_QUEUE);
    tokio::spawn(CapabilityPushes::new(state.clone()).run(relay_pushes));
    tokio::spawn(async move {
        run_relay_loop(state, offers, sealed).await;
    });
}

async fn run_relay_loop(
    state: RelayState,
    offers: Option<Arc<dyn LinkOffers>>,
    relay_pushes: mpsc::Receiver<SealedPush>,
) {
    let Some(link) = state.convex.clone() else {
        info!("NEMU_CONVEX_SITE_URL unset; relay client disabled");
        return;
    };
    state.home.health.set_relay(false);
    let site_url = link.site_url;
    let convex = link.sessions;
    let cloud_url = convex_cloud_url(&site_url, link.cloud_url_override.as_deref());

    info!(%cloud_url, "relay client started");
    spawn_registration_recorder(state.clone(), convex.clone());
    crate::claim_window::spawn_claim_window_reports(
        state.home.db.clone(),
        &site_url,
        convex.clone(),
    );
    spawn_relay_pushes(state.clone(), site_url.clone(), relay_pushes);
    {
        use crate::outbox_sink::HttpSink;
        use nemu_home::pairing::outbox::spawn_publisher;
        spawn_publisher::<nemu_home::pairing::routing::RoutingOutbox>(
            state.home.clone(),
            HttpSink::new(&site_url, "/membership/publish", convex.clone()),
        );
        spawn_publisher::<nemu_home::pairing::invitations::InvitationOutbox>(
            state.home.clone(),
            HttpSink::new(&site_url, "/invitations/publish", convex.clone()),
        );
    }

    loop {
        match run_subscription_relay(&state, &convex, &cloud_url, offers.clone()).await {
            Ok(()) => {
                warn!("relay subscription ended; reconnecting");
            }
            Err(e) => {
                warn!(error = %e, "relay subscription failed; entering HTTP fallback");
                reregister(&state, &convex).await;
                run_http_fallback(&state, &convex, &site_url).await;
            }
        }
        tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
    }
}

/// Retries recording the registration until the Home holds it, since a
/// healthy relay never re-registers and the gate stays closed until then.
fn spawn_registration_recorder(state: RelayState, convex: Arc<ControllerSessions>) {
    tokio::spawn(async move {
        loop {
            match convex.record_accepted(&state.home.db).await {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => warn!(%error, "recording the Convex registration failed"),
            }
            tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
        }
    });
}

/// Posts the Relay watches' sealed pushes to the mailbox one at a time, so
/// they arrive in counter order.
fn spawn_relay_pushes(state: RelayState, site_url: String, mut sealed: mpsc::Receiver<SealedPush>) {
    tokio::spawn(async move {
        while let Some(push) = sealed.recv().await {
            let via = &mut RespondVia::Http {
                site_url: &site_url,
            };
            if let Err(error) = respond(&state, via, &push).await {
                // The watch's next push skips a counter, so its client
                // sees the gap and re-reads the capability snapshot.
                warn!(%error, "failed to post a capability push");
            }
        }
    });
}

/// Registers again, after Convex stopped answering. Logs and carries on on
/// failure; the next round tries again.
async fn reregister(state: &RelayState, convex: &ControllerSessions) {
    if let Err(error) = convex.register(&state.home.db).await {
        warn!(%error, "Convex re-registration failed");
    }
}

async fn run_subscription_relay(
    state: &RelayState,
    convex: &Arc<ControllerSessions>,
    cloud_url: &str,
    offers: Option<Arc<dyn LinkOffers>>,
) -> Result<(), String> {
    let mut client = ConvexClient::new(cloud_url)
        .await
        .map_err(|e| format!("convex client connect failed: {e}"))?;

    let fetcher = {
        let convex = convex.clone();
        Box::new(move |force_refresh: bool| {
            let convex = convex.clone();
            Box::pin(async move {
                if force_refresh {
                    convex.invalidate().await;
                }
                let token = convex.token().await.map_err(anyhow::Error::msg)?;
                Ok(AuthenticationToken::User(token))
            })
                as std::pin::Pin<
                    Box<
                        dyn std::future::Future<Output = anyhow::Result<AuthenticationToken>>
                            + Send,
                    >,
                >
        }) as convex::AuthTokenFetcher
    };

    client.set_auth_callback(Some(fetcher)).await;

    let mut sub = client
        .subscribe("relay:pendingForMe", BTreeMap::new())
        .await
        .map_err(|e| format!("subscribe pendingForMe failed: {e}"))?;

    let offers = match offers {
        Some(answerer) => match client.subscribe("setup:offersForMe", BTreeMap::new()).await {
            Ok(sub) => Some((answerer, sub)),
            Err(error) => {
                warn!(%error, "subscribing to Local link offers failed; browsers will use the Relay");
                None
            }
        },
        None => None,
    };

    info!("relay subscription active");
    state.home.health.set_relay(true);
    let outcome = relay_pending_messages(state, &mut client, &mut sub, offers).await;
    state.home.health.set_relay(false);
    outcome
}

/// Requests handled lately, oldest first.
#[derive(Default)]
struct Handled {
    order: VecDeque<String>,
    keys: HashSet<String>,
}

impl Handled {
    fn key(sealed: &SealedRequest) -> String {
        let header = &sealed.header;
        json!([header.access_client_id, header.request_id, header.counter]).to_string()
    }

    /// Records `sealed`; `false` when it was already handled.
    fn first_time(&mut self, sealed: &SealedRequest) -> bool {
        let key = Self::key(sealed);
        if !self.keys.insert(key.clone()) {
            return false;
        }
        self.order.push_back(key);
        if self.order.len() > RECENTLY_HANDLED
            && let Some(oldest) = self.order.pop_front()
        {
            self.keys.remove(&oldest);
        }
        true
    }
}

async fn relay_pending_messages(
    state: &RelayState,
    client: &mut ConvexClient,
    sub: &mut convex::QuerySubscription,
    mut offers: Option<(Arc<dyn LinkOffers>, convex::QuerySubscription)>,
) -> Result<(), String> {
    let mut handled = Handled::default();
    let mut answered = Answered::default();
    let mut mut_client = client.clone();

    loop {
        let next_offers = async {
            match offers.as_mut() {
                Some((_, sub)) => sub.next().await,
                None => std::future::pending().await,
            }
        };
        let result = tokio::select! {
            result = sub.next() => match result {
                Some(result) => result,
                None => return Ok(()),
            },
            listed = next_offers => {
                let Some((answerer, _)) = &offers else { continue };
                match listed.map(parse_offers) {
                    Some(Ok(listed)) => {
                        for offer in listed {
                            if answered.first_time(&offer.setup_id) {
                                spawn_answer(answerer.clone(), client.clone(), offer);
                            }
                        }
                    }
                    Some(Err(error)) => warn!(%error, "offersForMe result error"),
                    None => {
                        warn!("Local link offer subscription ended");
                        offers = None;
                    }
                }
                continue;
            }
        };
        let requests = match parse_pending_result(result) {
            Ok(requests) => requests,
            Err(e) => {
                warn!(error = %e, "pendingForMe result error");
                return Err(e);
            }
        };

        for sealed in requests {
            if !handled.first_time(&sealed) {
                continue;
            }
            let Some(reply) = handle_sealed_request(state, RequestPath::Relay, &sealed).await
            else {
                continue;
            };
            respond(state, &mut RespondVia::Convex(&mut mut_client), &reply).await?;
        }
    }
}

/// Offers already handed to the answerer, so a listing that still shows one
/// while it is being answered does not answer it twice. Offers expire within
/// minutes, so the most recent few are enough.
#[derive(Default)]
struct Answered(VecDeque<String>);

impl Answered {
    const KEPT: usize = 256;

    fn first_time(&mut self, setup_id: &str) -> bool {
        if self.0.iter().any(|seen| seen == setup_id) {
            return false;
        }
        if self.0.len() == Self::KEPT {
            self.0.pop_front();
        }
        self.0.push_back(setup_id.to_string());
        true
    }
}

fn parse_offers(result: FunctionResult) -> Result<Vec<LinkOffer>, String> {
    let value = match result {
        FunctionResult::Value(value) => value,
        FunctionResult::ErrorMessage(message) => return Err(message),
        FunctionResult::ConvexError(err) => return Err(err.message),
    };
    let JsonValue::Array(rows) = value.export() else {
        return Err("offers are not a list".to_string());
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect())
}

/// Answers one offer off the subscription loop, since gathering takes a
/// moment, and posts the signed answer.
fn spawn_answer(answerer: Arc<dyn LinkOffers>, mut client: ConvexClient, offer: LinkOffer) {
    tokio::spawn(async move {
        let Some(answer) = answerer.answer(&offer).await else {
            return;
        };
        let mut args = BTreeMap::new();
        args.insert("setupId".into(), Value::String(offer.setup_id.clone()));
        args.insert("answer".into(), Value::String(answer));
        match client.mutation("setup:answerAsController", args).await {
            Ok(FunctionResult::Value(_)) => {}
            Ok(FunctionResult::ErrorMessage(error)) => {
                warn!(%error, "posting a Local link answer failed")
            }
            Ok(FunctionResult::ConvexError(error)) => {
                warn!(error = %error.message, "posting a Local link answer failed")
            }
            Err(error) => warn!(%error, "posting a Local link answer failed"),
        }
    });
}

async fn run_http_fallback(state: &RelayState, convex: &ControllerSessions, site_url: &str) {
    let mut consecutive_failures: u32 = 0;
    for _ in 0..FALLBACK_ROUNDS_BEFORE_RETRY {
        let polled = poll_and_process_http(state, site_url).await;
        state.home.health.set_relay(polled.is_ok());
        match polled {
            Ok(processed) => {
                consecutive_failures = 0;
                if processed == 0 {
                    tokio::time::sleep(Duration::from_millis(FALLBACK_POLL_INTERVAL_MS)).await;
                }
            }
            Err(e) => {
                consecutive_failures = consecutive_failures.saturating_add(1);
                warn!(error = %e, failures = consecutive_failures, "relay HTTP fallback poll failed");
                if consecutive_failures >= 3 {
                    reregister(state, convex).await;
                }
                tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
            }
        }
    }
}

async fn poll_and_process_http(state: &RelayState, site_url: &str) -> Result<usize, String> {
    let url = format!("{}/relay/pending", site_url.trim_end_matches('/'));
    let convex = state
        .convex
        .as_ref()
        .map(|link| &link.sessions)
        .ok_or("Convex is not configured")?;
    let response = convex
        .post(&reqwest::Client::new(), &url, &json!({}))
        .await
        .map_err(|e| format!("pending {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        return Err(format!("pending failed ({status})"));
    }

    let pending: JsonValue = response
        .json()
        .await
        .map_err(|e| format!("pending decode failed: {e}"))?;
    let requests = sealed_requests(pending.get("messages").cloned().unwrap_or(JsonValue::Null))?;

    for sealed in &requests {
        let Some(reply) = handle_sealed_request(state, RequestPath::Relay, sealed).await else {
            continue;
        };
        if let Err(e) = respond(state, &mut RespondVia::Http { site_url }, &reply).await {
            warn!(error = %e, "failed to post relay reply");
        }
    }

    Ok(requests.len())
}

fn parse_pending_result(result: FunctionResult) -> Result<Vec<SealedRequest>, String> {
    let value = match result {
        FunctionResult::Value(value) => value,
        FunctionResult::ErrorMessage(message) => return Err(message),
        FunctionResult::ConvexError(err) => return Err(err.message),
    };
    sealed_requests(value.export())
}

/// The mailbox's sealed requests. One this Controller cannot read is
/// skipped, not the batch; it expires from the mailbox on its own.
fn sealed_requests(list: JsonValue) -> Result<Vec<SealedRequest>, String> {
    let JsonValue::Array(rows) = list else {
        return Err("pending requests are not a list".to_string());
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(integral_numbers(row)).ok())
        .collect())
}

/// Convex numbers are doubles, which export as JSON floats (`1.0`). The
/// header's integers are read back as integers.
fn integral_numbers(value: JsonValue) -> JsonValue {
    match value {
        JsonValue::Number(number) => match number.as_f64() {
            Some(float)
                if number.is_f64()
                    && float.fract() == 0.0
                    && (0.0..=nemu_home::relay_crypto::wire::MAX_SAFE_INTEGER as f64)
                        .contains(&float) =>
            {
                json!(float as u64)
            }
            _ => JsonValue::Number(number),
        },
        JsonValue::Array(items) => {
            JsonValue::Array(items.into_iter().map(integral_numbers).collect())
        }
        JsonValue::Object(map) => JsonValue::Object(
            map.into_iter()
                .map(|(key, value)| (key, integral_numbers(value)))
                .collect(),
        ),
        other => other,
    }
}

/// Posts a sealed response or push to the mailbox.
async fn respond(
    state: &RelayState,
    respond_via: &mut RespondVia<'_>,
    reply: &impl Serialize,
) -> Result<(), String> {
    let sealed = serde_json::to_value(reply).map_err(|e| format!("reply encode failed: {e}"))?;
    match respond_via {
        RespondVia::Convex(client) => {
            let mut args = BTreeMap::new();
            args.insert(
                "sealed".into(),
                Value::try_from(sealed).map_err(|e| format!("reply encode failed: {e}"))?,
            );
            match client
                .mutation("relay:respondAsController", args)
                .await
                .map_err(|e| format!("respond mutation failed: {e}"))?
            {
                FunctionResult::Value(_) => Ok(()),
                FunctionResult::ErrorMessage(message) => Err(message),
                FunctionResult::ConvexError(err) => Err(err.message),
            }
        }
        RespondVia::Http { site_url } => {
            let url = format!("{}/relay/respond", site_url.trim_end_matches('/'));
            let convex = state
                .convex
                .as_ref()
                .map(|link| &link.sessions)
                .ok_or("Convex is not configured")?;
            let response = convex
                .post(&reqwest::Client::new(), &url, &json!({ "sealed": sealed }))
                .await
                .map_err(|e| format!("respond {e}"))?;
            if !response.status().is_success() {
                let status = response.status();
                return Err(format!("respond failed ({status})"));
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealed_row(counter: JsonValue) -> JsonValue {
        json!({
            "header": {
                "controllerId": "nemu_00000000feedbeef",
                "identityEpoch": 1.0,
                "accessClientId": "ac",
                "requestId": "r1",
                "counter": counter,
                "expiresAt": 1_700_000_000_000.0_f64,
            },
            "enc": "e",
            "ciphertext": "c",
            "signature": "s",
        })
    }

    #[test]
    fn convex_doubles_read_back_as_header_integers() {
        let requests = sealed_requests(json!([sealed_row(json!(7.0))])).unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header.counter, 7);
        assert_eq!(requests[0].header.expires_at, 1_700_000_000_000);
    }

    #[test]
    fn an_unreadable_row_is_skipped_not_the_batch() {
        let requests = sealed_requests(json!([
            sealed_row(json!(1.5)),
            { "payload": "old plaintext row" },
            sealed_row(json!(2.0)),
        ]))
        .unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header.counter, 2);
        assert!(sealed_requests(json!({ "not": "a list" })).is_err());
    }

    #[test]
    fn a_request_is_handled_once_however_often_it_is_listed() {
        let request: SealedRequest =
            serde_json::from_value(integral_numbers(sealed_row(json!(1.0)))).unwrap();
        let mut handled = Handled::default();
        assert!(handled.first_time(&request));
        assert!(!handled.first_time(&request));
        let retry = SealedRequest {
            header: nemu_home::relay_crypto::envelope::RequestHeader {
                counter: 2,
                ..request.header.clone()
            },
            ..request
        };
        assert!(handled.first_time(&retry));
    }
}
