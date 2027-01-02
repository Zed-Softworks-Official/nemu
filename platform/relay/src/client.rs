use std::collections::{HashSet, VecDeque};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream::Peekable;
use serde::Serialize;
use serde_json::{Value as JsonValue, json};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::handler::{RequestPath, handle_sealed_request};
use crate::link::{LinkOffer, LinkOffers};
use crate::live::{Listing, LiveConnection};
use crate::outbox_sink::HttpSink;
use crate::registration::ControllerSessions;
use crate::state::{ConvexLink, RelayState};
use crate::watches::{CapabilityPushes, RelayPush};
use nemu_home::pairing::invitations::InvitationOutbox;
use nemu_home::pairing::outbox::{ConvexDeployment, run_publisher};
use nemu_home::pairing::routing::RoutingOutbox;
use nemu_home::relay_crypto::envelope::SealedRequest;

const FALLBACK_POLL_INTERVAL_MS: u64 = 15_000;
const IDLE_BACKOFF_MS: u64 = 5_000;
const FALLBACK_ROUNDS_BEFORE_RETRY: u32 = 4;
const SUBSCRIPTION_HANDSHAKE: Duration = Duration::from_secs(10);
const RECENTLY_HANDLED: usize = 1024;
pub(crate) const PUSH_QUEUE: usize = 256;

enum RespondVia<'a> {
    Live(&'a dyn LiveConnection),
    Http(&'a ConvexLink),
}

pub fn spawn_relay_loop(state: RelayState, offers: Option<Arc<dyn LinkOffers>>) {
    let (relay_pushes, sealed) = mpsc::channel::<RelayPush>(PUSH_QUEUE);
    tokio::spawn(CapabilityPushes::new(state.clone()).run(relay_pushes));
    spawn_relay_pushes(state.clone(), sealed);
    let Some(link) = state.convex.clone() else {
        info!("NEMU_CONVEX_SITE_URL unset; relay client disabled");
        return;
    };
    state.home.health.set_relay(false);
    tokio::spawn(async move {
        nemu_home::home_backups::until_restore_commits(&state.home).await;
        if let Err(error) = link.sessions.keep_retirement_in(&state.home.db).await {
            warn!(%error, "reading whether this Controller was replaced failed");
        }
        if let Err(error) = link
            .sessions
            .register(&state.home.db, &state.home.system)
            .await
        {
            warn!(%error, "initial Convex registration failed; will retry from relay loop");
        }
        spawn_registration_recorder(state.clone(), link.sessions.clone());
        crate::claim_window::spawn_claim_window_reports(
            state.home.clone(),
            &link.site_url,
            link.sessions.clone(),
        );
        crate::health_alerts::spawn_health_alerts(
            state.home.clone(),
            &link.site_url,
            link.sessions.clone(),
        );
        spawn_publishers(&state, &link, ConvexDeployment::Production);
        run_link(state, link, ConvexDeployment::Production, offers).await;
    });
}

pub(crate) fn spawn_publishers(
    state: &RelayState,
    link: &ConvexLink,
    deployment: ConvexDeployment,
) -> [JoinHandle<()>; 2] {
    [
        link.sessions
            .spawn_until_retired(run_publisher::<RoutingOutbox>(
                state.home.clone(),
                deployment,
                HttpSink::new(&link.site_url, "/membership/publish", link.sessions.clone()),
            )),
        link.sessions
            .spawn_until_retired(run_publisher::<InvitationOutbox>(
                state.home.clone(),
                deployment,
                HttpSink::new(
                    &link.site_url,
                    "/invitations/publish",
                    link.sessions.clone(),
                ),
            )),
    ]
}

pub(crate) async fn run_link(
    state: RelayState,
    link: ConvexLink,
    deployment: ConvexDeployment,
    offers: Option<Arc<dyn LinkOffers>>,
) {
    info!(?deployment, site_url = %link.site_url, "relay client started");
    let relay = Relay {
        state: &state,
        link: &link,
        deployment,
    };
    while !link.sessions.retired() {
        match run_subscription_relay(&relay, offers.clone()).await {
            Ok(()) => {
                warn!(?deployment, "relay subscription ended; reconnecting");
            }
            Err(e) => {
                warn!(error = %e, ?deployment, "relay subscription failed; entering HTTP fallback");
                relay.reregister().await;
                run_http_fallback(&relay).await;
            }
        }
        if link.sessions.retired() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
    }
    relay.set_health(false);
    info!(
        ?deployment,
        "relay client stopped: this Controller was replaced"
    );
}

struct Relay<'a> {
    state: &'a RelayState,
    link: &'a ConvexLink,
    deployment: ConvexDeployment,
}

impl Relay<'_> {
    fn path(&self) -> RequestPath {
        RequestPath::Relay(self.deployment)
    }

    fn set_health(&self, up: bool) {
        if self.deployment == ConvexDeployment::Production {
            self.state.home.health.set_relay(up);
        }
    }

    async fn reregister(&self) {
        let registered = match self.deployment {
            ConvexDeployment::Production => {
                self.link
                    .sessions
                    .register(&self.state.home.db, &self.state.home.system)
                    .await
            }
            ConvexDeployment::Canary => self.link.sessions.register_with_convex().await,
        };
        if let Err(error) = registered {
            warn!(%error, deployment = ?self.deployment, "Convex re-registration failed");
        }
    }
}

fn spawn_registration_recorder(state: RelayState, convex: Arc<ControllerSessions>) {
    let sessions = Arc::clone(&convex);
    sessions.spawn_until_retired(async move {
        loop {
            match convex
                .record_accepted(&state.home.db, &state.home.system)
                .await
            {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => warn!(%error, "recording the Convex registration failed"),
            }
            tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
        }
    });
}

fn spawn_relay_pushes(state: RelayState, mut sealed: mpsc::Receiver<RelayPush>) {
    tokio::spawn(async move {
        while let Some((deployment, push)) = sealed.recv().await {
            let Some(link) = state.link(deployment) else {
                continue;
            };
            if link.sessions.retired() {
                continue;
            }
            if let Err(error) = respond(RespondVia::Http(&link), &push).await {
                warn!(%error, ?deployment, "failed to post a capability push");
            }
        }
    });
}

async fn run_subscription_relay(
    relay: &Relay<'_>,
    offers: Option<Arc<dyn LinkOffers>>,
) -> Result<(), String> {
    let (connection, mut sub, offers) =
        tokio::time::timeout(SUBSCRIPTION_HANDSHAKE, subscribe(relay, offers))
            .await
            .map_err(|_| "convex subscription handshake timed out".to_string())??;
    info!(deployment = ?relay.deployment, "relay subscription active");
    relay.set_health(true);
    let outcome = relay_pending_messages(relay, &connection, &mut sub, offers).await;
    relay.set_health(false);
    outcome
}

type Subscribed = (
    Arc<dyn LiveConnection>,
    Peekable<Listing>,
    Option<(Arc<dyn LinkOffers>, Listing)>,
);

async fn subscribe(
    relay: &Relay<'_>,
    offers: Option<Arc<dyn LinkOffers>>,
) -> Result<Subscribed, String> {
    info!(deployment = ?relay.deployment, "connecting the relay subscription");
    let connection = relay.link.live.connect(&relay.link.sessions).await?;
    let mut sub = connection.subscribe("relay:pendingForMe").await?.peekable();
    let offers = match offers {
        Some(answerer) => match connection.subscribe("setup:offersForMe").await {
            Ok(sub) => Some((answerer, sub)),
            Err(error) => {
                warn!(%error, "subscribing to Local link offers failed; browsers will use the Relay");
                None
            }
        },
        None => None,
    };
    Pin::new(&mut sub).peek().await;
    Ok((connection, sub, offers))
}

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
    relay: &Relay<'_>,
    connection: &Arc<dyn LiveConnection>,
    sub: &mut Peekable<Listing>,
    mut offers: Option<(Arc<dyn LinkOffers>, Listing)>,
) -> Result<(), String> {
    let mut handled = Handled::default();
    let mut answered = Answered::default();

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
                match listed.map(|listed| listed.and_then(parse_offers)) {
                    Some(Ok(listed)) => {
                        for offer in listed {
                            if answered.first_time(&offer.setup_id) {
                                spawn_answer(answerer.clone(), connection.clone(), offer);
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
        let requests = match result.and_then(sealed_requests) {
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
            let Some(reply) = handle_sealed_request(relay.state, relay.path(), &sealed).await
            else {
                continue;
            };
            respond(RespondVia::Live(connection.as_ref()), &reply).await?;
        }
    }
}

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

fn parse_offers(value: JsonValue) -> Result<Vec<LinkOffer>, String> {
    let JsonValue::Array(rows) = value else {
        return Err("offers are not a list".to_string());
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).ok())
        .collect())
}

fn spawn_answer(
    answerer: Arc<dyn LinkOffers>,
    connection: Arc<dyn LiveConnection>,
    offer: LinkOffer,
) {
    tokio::spawn(async move {
        let Some(answer) = answerer.answer(&offer).await else {
            return;
        };
        let args = json!({ "setupId": offer.setup_id, "answer": answer });
        if let Err(error) = connection.mutation("setup:answerAsController", args).await {
            warn!(%error, "posting a Local link answer failed");
        }
    });
}

async fn run_http_fallback(relay: &Relay<'_>) {
    let mut consecutive_failures: u32 = 0;
    for _ in 0..FALLBACK_ROUNDS_BEFORE_RETRY {
        if relay.link.sessions.retired() {
            return;
        }
        let polled = poll_and_process_http(relay).await;
        relay.set_health(polled.is_ok());
        match polled {
            Ok(processed) => {
                consecutive_failures = 0;
                if processed == 0 {
                    tokio::time::sleep(Duration::from_millis(FALLBACK_POLL_INTERVAL_MS)).await;
                }
            }
            Err(e) => {
                consecutive_failures = consecutive_failures.saturating_add(1);
                warn!(error = %e, failures = consecutive_failures, deployment = ?relay.deployment, "relay HTTP fallback poll failed");
                if consecutive_failures >= 3 {
                    relay.reregister().await;
                }
                tokio::time::sleep(Duration::from_millis(IDLE_BACKOFF_MS)).await;
            }
        }
    }
}

async fn poll_and_process_http(relay: &Relay<'_>) -> Result<usize, String> {
    let response = relay
        .link
        .sessions
        .post(&relay.link.url("/relay/pending"), &json!({}))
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
        let Some(reply) = handle_sealed_request(relay.state, relay.path(), sealed).await else {
            continue;
        };
        if let Err(e) = respond(RespondVia::Http(relay.link), &reply).await {
            warn!(error = %e, "failed to post relay reply");
        }
    }

    Ok(requests.len())
}

fn sealed_requests(list: JsonValue) -> Result<Vec<SealedRequest>, String> {
    let JsonValue::Array(rows) = list else {
        return Err("pending requests are not a list".to_string());
    };
    Ok(rows
        .into_iter()
        .filter_map(|row| serde_json::from_value(integral_numbers(row)).ok())
        .collect())
}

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

async fn respond(respond_via: RespondVia<'_>, reply: &impl Serialize) -> Result<(), String> {
    let sealed = serde_json::to_value(reply).map_err(|e| format!("reply encode failed: {e}"))?;
    match respond_via {
        RespondVia::Live(connection) => {
            connection
                .mutation("relay:respondAsController", json!({ "sealed": sealed }))
                .await
        }
        RespondVia::Http(link) => {
            let response = link
                .sessions
                .post(&link.url("/relay/respond"), &json!({ "sealed": sealed }))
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
