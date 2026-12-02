//! Seam 2 (NEM-318): Core's Local link listeners over real loopback sockets.
//! A test client connects to Core's WebSocket the way the app does, and to
//! Core's WebRTC endpoint with webrtc-rs the way the browser does, and its
//! requests reach the sealed handler tagged as a Local link.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use std::sync::Arc;
use std::time::Duration;

use bytes::BytesMut;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceGatheringState,
    RTCSessionDescription,
};

use super::fixture::{CONTROLLER_ID, Client, Home, identity_body, pair};
use super::service_log_tests::FakeLogReader;
use crate::local_link::LocalLinks;
use crate::local_link::OfferRefused;
use nemu_home::relay_crypto::envelope::{
    RequestHeader, RequestKeys, SealedPush, SealedRequest, SealedResponse, open_push,
    open_response, seal_request,
};
use nemu_home::relay_crypto::local_link_answer::{AnswerPeer, sign_answer};
use nemu_home::relay_crypto::replay::ReplayWindow;
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UpdaterControl, UpdaterLinkAnswer,
};
use nemu_local_link::{EndpointConfig, Error as LinkError};
use nemu_relay::handler::INITIAL_IDENTITY_EPOCH;
use nemu_relay::link::LinkOffer;

const WAIT: Duration = Duration::from_secs(15);

/// The refusal a Local-link-only action gets when its path isn't one.
const RELAY_REFUSAL: &str =
    "\"getMatterWifi\" is not available over Relay. It needs this phone on the Home network.";

struct Sent {
    sealed: SealedRequest,
    keys: RequestKeys,
}

fn seal(client: &Client, counter: u64, action: &Value) -> Sent {
    let header = RequestHeader {
        controller_id: CONTROLLER_ID.into(),
        identity_epoch: INITIAL_IDENTITY_EPOCH,
        access_client_id: client.access_client_id.clone(),
        request_id: format!("link-{counter}"),
        counter,
        expires_at: u64::try_from(Utc::now().timestamp_millis()).unwrap() + 20_000,
    };
    let (sealed, keys) = seal_request(
        header,
        action.to_string().as_bytes(),
        &client.pinned.encryption_key,
        &client.signing,
    )
    .unwrap();
    Sent { sealed, keys }
}

fn request_message(sent: &Sent) -> Vec<u8> {
    serde_json::to_vec(&json!({ "type": "request", "sealed": sent.sealed })).unwrap()
}

/// Opens Core's response message against the pinned Controller key.
fn open(client: &Client, sent: &Sent, message: &[u8]) -> Value {
    let message: Value = serde_json::from_slice(message).unwrap();
    assert_eq!(message["type"], "response", "{message}");
    let sealed: SealedResponse = serde_json::from_value(message["sealed"].clone()).unwrap();
    let plaintext = open_response(
        &sealed,
        &sent.sealed,
        &sent.keys,
        &client.pinned.signing_key,
    )
    .unwrap();
    serde_json::from_slice(&plaintext).unwrap()
}

// ---------------------------------------------------------------------------
// WebSocket, as the app connects

async fn serve_core(home: &Home) -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = crate::local_link::routes(home.relay());
    tokio::spawn(crate::listen::serve(listener, app));
    address
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_request_over_the_app_websocket_reaches_the_handler_as_a_local_link() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 41, identity_body("user-1", "owner@example.com")).await;
    let address = serve_core(&home).await;

    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}/link"))
        .await
        .expect("Core upgrades the app's WebSocket");

    socket
        .send(Message::text(r#"{"type":"not a message"}"#))
        .await
        .unwrap();
    let rooms = seal(&client, 1, &json!({ "type": "getRooms" }));
    socket
        .send(Message::binary(request_message(&rooms)))
        .await
        .unwrap();
    let listed = open(&client, &rooms, &next_message(&mut socket).await);
    assert!(listed.get("error").is_none(), "{listed}");

    let wifi = seal(&client, 2, &json!({ "type": "getMatterWifi" }));
    socket
        .send(Message::text(
            String::from_utf8(request_message(&wifi)).unwrap(),
        ))
        .await
        .unwrap();
    let reply = open(&client, &wifi, &next_message(&mut socket).await);
    assert_ne!(reply["error"]["message"], RELAY_REFUSAL, "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_pairing_handshake_over_the_app_websocket_is_answered_on_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let address = serve_core(&home).await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}/link"))
        .await
        .expect("Core upgrades the app's WebSocket");

    let start = json!({ "type": "handshake", "message": { "type": "startPairing" } });
    socket.send(Message::text(start.to_string())).await.unwrap();

    let reply: Value = serde_json::from_slice(&next_message(&mut socket).await).unwrap();
    assert_eq!(reply["type"], "handshake", "{reply}");
    assert_eq!(reply["message"]["type"], "signedPairingStart", "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_service_log_tail_pushes_its_lines_down_the_app_websocket() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let logs = FakeLogReader::answering(&["core started"], false);
    let home = Home::new().await.with_service_log(logs.clone());
    let client = pair(&home, 42, identity_body("user-1", "owner@example.com")).await;
    let address = serve_core(&home).await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}/link"))
        .await
        .expect("Core upgrades the app's WebSocket");

    let tail = seal(
        &client,
        1,
        &json!({ "type": "tailServiceLog", "service": "core" }),
    );
    socket
        .send(Message::binary(request_message(&tail)))
        .await
        .unwrap();
    let started = open(&client, &tail, &next_message(&mut socket).await);
    assert_eq!(started["type"], "serviceLogTailStarted", "{started}");

    logs.append("coordinator ready").await;
    let message: Value = serde_json::from_slice(&next_message(&mut socket).await).unwrap();
    assert_eq!(message["type"], "push", "{message}");
    let push: SealedPush = serde_json::from_value(message["sealed"].clone()).unwrap();
    let (line, _) = open_push(
        &push,
        &tail.sealed.header,
        &tail.keys,
        &client.pinned.signing_key,
        &ReplayWindow::default(),
    )
    .expect("the push opens with the tail request's keys");
    assert_eq!(
        serde_json::from_slice::<Value>(&line).unwrap(),
        json!({ "type": "serviceLogLine", "requestId": "link-1", "line": "coordinator ready" })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_gets_only_as_many_app_websockets_as_the_limit() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 43, identity_body("user-1", "owner@example.com")).await;
    let address = serve_core(&home).await;
    let mut counter = 0;
    let mut get_rooms = async |socket: &mut tokio_tungstenite::WebSocketStream<_>| {
        counter += 1;
        let rooms = seal(&client, counter, &json!({ "type": "getRooms" }));
        socket
            .send(Message::binary(request_message(&rooms)))
            .await
            .unwrap();
        tokio::time::timeout(WAIT, socket.next())
            .await
            .expect("Core answers or closes")
            .and_then(Result::ok)
            .filter(|message| message.is_binary() || message.is_text())
    };
    let connect = async || {
        tokio_tungstenite::connect_async(format!("ws://{address}/link"))
            .await
            .expect("Core upgrades the app's WebSocket")
            .0
    };

    let mut open_links = Vec::new();
    for _ in 0..nemu_relay::MAX_LINKS_PER_CLIENT {
        let mut socket = connect().await;
        assert!(get_rooms(&mut socket).await.is_some());
        open_links.push(socket);
    }
    let mut extra = connect().await;
    assert_eq!(
        get_rooms(&mut extra).await,
        None,
        "a link past the limit was answered"
    );

    open_links.pop().unwrap().close(None).await.unwrap();
    let mut socket = connect().await;
    let mut answered = None;
    for _ in 0..50 {
        answered = get_rooms(&mut socket).await;
        if answered.is_some() {
            break;
        }
        socket = connect().await;
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(answered.is_some(), "a closed link did not free its place");
}

async fn next_message<S>(socket: &mut tokio_tungstenite::WebSocketStream<S>) -> Vec<u8>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    tokio::time::timeout(WAIT, socket.next())
        .await
        .expect("Core answers")
        .expect("the WebSocket is open")
        .unwrap()
        .into_data()
        .to_vec()
}

// ---------------------------------------------------------------------------
// WebRTC, as the browser connects

fn loopback_links(home: &Home, config: EndpointConfig) -> LocalLinks {
    LocalLinks::new(
        home.relay(),
        EndpointConfig {
            bind: vec!["127.0.0.1:0".parse().unwrap()],
            ..config
        },
    )
}

fn offer_from(account_id: &str, browser: &Browser) -> LinkOffer {
    LinkOffer {
        setup_id: "setup-1".into(),
        offer: browser.offer.clone(),
        account_id: account_id.into(),
        account_email: None,
    }
}

fn offer_with_email(account_id: &str, email: &str, browser: &Browser) -> LinkOffer {
    LinkOffer {
        account_email: Some(email.into()),
        ..offer_from(account_id, browser)
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_claimed_controller_answers_only_its_members_and_invitees() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(None, "invitee@example.com", "member", "pending")
        .await;
    let links = loopback_links(&home, EndpointConfig::default());
    let browser = Browser::offer().await;

    links
        .answer_offer(&offer_from("owner-1", &browser))
        .await
        .expect("a Member's offer is answered");
    links
        .answer_offer(&offer_with_email(
            "invitee-1",
            "Invitee@Example.com",
            &browser,
        ))
        .await
        .expect("an invitee's offer is answered");
    for stranger in [
        offer_from("stranger-1", &browser),
        offer_with_email("stranger-1", "stranger@example.com", &browser),
    ] {
        assert!(matches!(
            links.answer_offer(&stranger).await.unwrap_err(),
            OfferRefused::NotForThisAccount
        ));
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unclaimed_controller_answers_anyone_only_while_its_claim_window_is_open() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let links = loopback_links(&home, EndpointConfig::default());
    let browser = Browser::offer().await;

    assert!(matches!(
        links
            .answer_offer(&offer_from("stranger-1", &browser))
            .await
            .unwrap_err(),
        OfferRefused::NotForThisAccount
    ));
    nemu_home::pairing::claim::open_on_boot(&home.state.db, CONTROLLER_ID, chrono::Utc::now())
        .await
        .unwrap()
        .expect("the window opens");
    links
        .answer_offer(&offer_from("stranger-1", &browser))
        .await
        .expect("anyone may claim while the window is open");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_browser_reaches_the_handler_as_a_local_link_with_a_signed_host_only_answer() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 42, identity_body("user-1", "owner@example.com")).await;
    let links = loopback_links(&home, EndpointConfig::default());
    let mut browser = Browser::offer().await;

    let signed = links
        .answer_offer(&offer_from("user-1", &browser))
        .await
        .unwrap();

    assert_eq!(signed.controller_id, CONTROLLER_ID);
    assert!(
        signed
            .answer
            .contains(&format!("a=fingerprint:{}", signed.fingerprint))
    );
    let candidates: Vec<&str> = signed
        .answer
        .lines()
        .filter(|line| line.starts_with("a=candidate:"))
        .collect();
    assert!(!candidates.is_empty(), "{}", signed.answer);
    for candidate in candidates {
        assert!(candidate.contains(" typ host"), "{candidate}");
    }

    browser.accept_answer(&signed.answer).await;
    let wifi = seal(&client, 1, &json!({ "type": "getMatterWifi" }));
    browser.send(&request_message(&wifi)).await;
    let reply = open(&client, &wifi, &browser.recv().await);
    assert_ne!(reply["error"]["message"], RELAY_REFUSAL, "{reply}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_envelope_larger_than_64_kb_reaches_the_handler_over_webrtc() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 43, identity_body("user-1", "owner@example.com")).await;
    let links = loopback_links(&home, EndpointConfig::default());
    let mut browser = Browser::offer().await;
    let signed = links
        .answer_offer(&offer_from("user-1", &browser))
        .await
        .unwrap();
    browser.accept_answer(&signed.answer).await;

    let room = json!({ "type": "createRoom", "name": "x".repeat(100_000) });
    let sent = seal(&client, 1, &room);
    let message = request_message(&sent);
    assert!(message.len() > 64 * 1024);
    browser.send(&message).await;

    let reply = open(&client, &sent, &browser.recv().await);
    assert!(reply.is_object(), "{reply}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_account_gets_only_as_many_links_as_the_limit() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("account-1"), "one@example.com", "owner", "active")
        .await;
    home.member(Some("account-2"), "two@example.com", "member", "active")
        .await;
    let links = loopback_links(
        &home,
        EndpointConfig {
            max_links_per_client: 1,
            ..EndpointConfig::default()
        },
    );
    let first = Browser::offer().await;
    let second = Browser::offer().await;

    let _open = links
        .answer_offer(&offer_from("account-1", &first))
        .await
        .unwrap();

    assert!(matches!(
        links
            .answer_offer(&offer_from("account-1", &second))
            .await
            .unwrap_err(),
        OfferRefused::Link(LinkError::TooManyLinks)
    ));
    links
        .answer_offer(&offer_from("account-2", &second))
        .await
        .expect("another Account has its own limit");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_link_an_access_client_claims_frees_its_accounts_unpaired_slot() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let client = pair(&home, 44, identity_body("user-1", "owner@example.com")).await;
    let links = loopback_links(
        &home,
        EndpointConfig {
            max_links_per_client: 1,
            ..EndpointConfig::default()
        },
    );
    let mut first = Browser::offer().await;
    let signed = links
        .answer_offer(&offer_from("user-1", &first))
        .await
        .unwrap();
    first.accept_answer(&signed.answer).await;
    let session = seal(&client, 1, &json!({ "type": "getSession" }));
    first.send(&request_message(&session)).await;
    open(&client, &session, &first.recv().await);

    // The first link now counts against its Access Client's limit, so a
    // second tab of the same Account gets its own link.
    let second = Browser::offer().await;
    links
        .answer_offer(&offer_from("user-1", &second))
        .await
        .expect("the claimed link no longer holds the Account's slot");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_idle_link_is_closed() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("account-1"), "one@example.com", "owner", "active")
        .await;
    let links = loopback_links(
        &home,
        EndpointConfig {
            idle_timeout: Duration::from_millis(500),
            ..EndpointConfig::default()
        },
    );
    let mut browser = Browser::offer().await;
    let signed = links
        .answer_offer(&offer_from("account-1", &browser))
        .await
        .unwrap();
    browser.accept_answer(&signed.answer).await;

    assert!(browser.closed().await, "Core closes an idle link");
}

/// An Updater whose link endpoint is a real one on loopback. Each link
/// answers every message with `UPDATING`, and each answer is recorded.
struct LinkingUpdater {
    endpoint: nemu_local_link::Endpoint,
    answered: std::sync::Mutex<Vec<(String, UpdaterLinkAnswer)>>,
}

const UPDATING: &str =
    r#"{"updating":true,"kind":"install","step":"installing","stepProgress":{"done":2,"total":5}}"#;

impl UpdaterControl for LinkingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err("not under test".into())
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err("not under test".into())
    }

    fn rollback(&self) -> Result<(), String> {
        Err("not under test".into())
    }

    fn switch_channel(&self, _channel: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".into())
    }

    fn maintenance_mode(&self) -> bool {
        false
    }

    fn open_link(&self, client: &str, offer: &str) -> Result<UpdaterLinkAnswer, String> {
        let runtime = tokio::runtime::Handle::current();
        let (answer, mut link) = tokio::task::block_in_place(|| {
            runtime.block_on(
                self.endpoint
                    .accept(nemu_local_link::ClientKey::new(client), offer),
            )
        })
        .map_err(|error| error.to_string())?;
        runtime.spawn(async move {
            while link.recv().await.is_some() {
                if link.send(UPDATING.as_bytes()).await.is_err() {
                    return;
                }
            }
        });
        let answer = UpdaterLinkAnswer {
            answer: answer.sdp,
            fingerprint: answer.fingerprint,
        };
        self.answered
            .lock()
            .unwrap()
            .push((client.to_string(), answer.clone()));
        Ok(answer)
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_updater_link_is_set_up_through_core_which_signs_the_updaters_answer() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let updater = Arc::new(LinkingUpdater {
        endpoint: nemu_local_link::Endpoint::new(EndpointConfig {
            bind: vec!["127.0.0.1:0".parse().unwrap()],
            ..EndpointConfig::default()
        }),
        answered: std::sync::Mutex::default(),
    });
    let mut home = Home::new().await;
    home.state.updater = updater.clone();
    let home = home.rebuilt();
    let client = pair(&home, 44, identity_body("user-1", "owner@example.com")).await;
    let links = loopback_links(&home, EndpointConfig::default());
    let mut browser = Browser::offer().await;
    let signed = links
        .answer_offer(&offer_from("user-1", &browser))
        .await
        .unwrap();
    browser.accept_answer(&signed.answer).await;
    let mut to_updater = Browser::offer().await;

    let open_updater_link = seal(
        &client,
        1,
        &json!({ "type": "openUpdaterLink", "offer": to_updater.offer }),
    );
    browser.send(&request_message(&open_updater_link)).await;
    let reply = open(&client, &open_updater_link, &browser.recv().await);

    let answered = updater.answered.lock().unwrap().clone();
    let [(answered_for, updaters)] = answered.as_slice() else {
        panic!("the Updater answered {} offers", answered.len());
    };
    assert_eq!(answered_for, &client.access_client_id);
    let vouched = sign_answer(
        &home.state.identity.keypair.signing_key,
        AnswerPeer::Updater,
        CONTROLLER_ID,
        &to_updater.offer,
        &updaters.answer,
        &updaters.fingerprint,
    );
    let mut expected = serde_json::to_value(&vouched).unwrap();
    expected["type"] = json!("updaterLink");
    assert_eq!(reply, expected);

    to_updater.accept_answer(&updaters.answer).await;
    to_updater.send(br#"{"type":"status"}"#).await;
    assert_eq!(to_updater.recv().await, UPDATING.as_bytes());
}

// ---------------------------------------------------------------------------
// A webrtc-rs browser, framing messages by hand from the documented wire
// format (`nemu-local-link`'s frame.rs).

const LAST: u8 = 1;
const MORE: u8 = 0;
const CHUNK_PAYLOAD: usize = 64 * 1024 - 1;

struct Browser {
    pc: Arc<dyn PeerConnection>,
    channel: Arc<dyn DataChannel>,
    opened: Option<oneshot::Receiver<()>>,
    messages: mpsc::UnboundedReceiver<Vec<u8>>,
    offer: String,
}

struct Gathered(std::sync::Mutex<Option<oneshot::Sender<()>>>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Gathered {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete
            && let Some(done) = self.0.lock().unwrap().take()
        {
            let _ = done.send(());
        }
    }
}

impl Browser {
    async fn offer() -> Self {
        let (gathered, gathering) = oneshot::channel();
        let pc: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_handler(Arc::new(Gathered(std::sync::Mutex::new(Some(gathered)))))
                .with_udp_addrs(vec!["127.0.0.1:0".to_string()])
                .build()
                .await
                .unwrap(),
        );
        let channel = pc.create_data_channel("nemu", None).await.unwrap();
        let (opened_tx, opened) = oneshot::channel();
        let (messages_tx, messages) = mpsc::unbounded_channel();
        tokio::spawn(read_frames(channel.clone(), opened_tx, messages_tx));

        let offer = pc.create_offer(None).await.unwrap();
        pc.set_local_description(offer).await.unwrap();
        tokio::time::timeout(WAIT, gathering)
            .await
            .unwrap()
            .unwrap();
        let offer = pc.local_description().await.unwrap().sdp;
        Self {
            pc,
            channel,
            opened: Some(opened),
            messages,
            offer,
        }
    }

    async fn accept_answer(&mut self, answer_sdp: &str) {
        let answer = RTCSessionDescription::answer(answer_sdp.to_owned()).unwrap();
        self.pc.set_remote_description(answer).await.unwrap();
        if let Some(opened) = self.opened.take() {
            tokio::time::timeout(WAIT, opened).await.unwrap().unwrap();
        }
    }

    async fn send(&self, message: &[u8]) {
        let mut chunks = message.chunks(CHUNK_PAYLOAD).peekable();
        while let Some(chunk) = chunks.next() {
            let mut frame = BytesMut::with_capacity(chunk.len() + 1);
            frame.extend_from_slice(&[if chunks.peek().is_some() { MORE } else { LAST }]);
            frame.extend_from_slice(chunk);
            self.channel.send(frame).await.unwrap();
        }
    }

    async fn recv(&mut self) -> Vec<u8> {
        tokio::time::timeout(WAIT, self.messages.recv())
            .await
            .expect("no message from Core")
            .expect("the browser's channel closed")
    }

    async fn closed(&mut self) -> bool {
        matches!(
            tokio::time::timeout(WAIT, self.messages.recv()).await,
            Ok(None)
        )
    }
}

async fn read_frames(
    channel: Arc<dyn DataChannel>,
    opened: oneshot::Sender<()>,
    messages: mpsc::UnboundedSender<Vec<u8>>,
) {
    let mut opened = Some(opened);
    let mut partial = Vec::new();
    while let Some(event) = channel.poll().await {
        match event {
            DataChannelEvent::OnOpen => {
                if let Some(opened) = opened.take() {
                    let _ = opened.send(());
                }
            }
            DataChannelEvent::OnMessage(frame) => {
                assert!(frame.data.len() <= 64 * 1024, "a chunk over 64 KB");
                let (flag, payload) = frame.data.split_first().unwrap();
                partial.extend_from_slice(payload);
                if *flag == LAST {
                    let _ = messages.send(std::mem::take(&mut partial));
                }
            }
            DataChannelEvent::OnClose => break,
            _ => {}
        }
    }
}
