mod common;

use std::net::SocketAddr;
use std::time::Duration;

use common::{Browser, free_udp_port, sdp_attribute};
use nemu_local_link::{ClientKey, Endpoint, EndpointConfig};
use rtc::ice::attributes::control::AttrControlling;
use rtc::ice::attributes::priority::PriorityAttr;
use rtc::stun::attributes::ATTR_USERNAME;
use rtc::stun::fingerprint::FINGERPRINT;
use rtc::stun::integrity::MessageIntegrity;
use rtc::stun::message::{BINDING_REQUEST, Message, Setter, TransactionId};
use rtc::stun::textattrs::Username;
use tokio::net::UdpSocket;

fn endpoint_on(address: SocketAddr) -> Endpoint {
    Endpoint::new(EndpointConfig {
        bind: vec![address],
        ..EndpointConfig::default()
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn two_links_share_the_configured_port_and_each_talks_to_its_own_browser() {
    let address = SocketAddr::from(([127, 0, 0, 1], free_udp_port()));
    let endpoint = endpoint_on(address);
    let mut first = Browser::offer().await;
    let mut second = Browser::offer().await;

    let (first_answer, mut first_link) = endpoint
        .accept(ClientKey::new("a"), &first.offer)
        .await
        .unwrap();
    let (second_answer, mut second_link) = endpoint
        .accept(ClientKey::new("b"), &second.offer)
        .await
        .unwrap();
    first.accept_answer(&first_answer.sdp).await;
    second.accept_answer(&second_answer.sdp).await;

    first.send(b"from the first browser").await;
    second.send(b"from the second browser").await;
    assert_eq!(first_link.recv().await.unwrap(), b"from the first browser");
    assert_eq!(
        second_link.recv().await.unwrap(),
        b"from the second browser"
    );

    first_link.send(b"to the first browser").await.unwrap();
    second_link.send(b"to the second browser").await.unwrap();
    assert_eq!(first.recv().await, b"to the first browser");
    assert_eq!(second.recv().await, b"to the second browser");

    for link in [&first_link, &second_link] {
        let route = link.route().await.expect("a connected link has a route");
        assert_eq!(route.local.address, address);
    }
}

fn binding_request(username: &str, password: &str) -> Vec<u8> {
    let provider = rtc::crypto::default_provider().unwrap();
    let mut message = Message::new();
    let setters: Vec<Box<dyn Setter + '_>> = vec![
        Box::new(BINDING_REQUEST),
        Box::new(TransactionId::new()),
        Box::new(Username::new(ATTR_USERNAME, username.to_owned())),
        Box::new(AttrControlling(7)),
        Box::new(PriorityAttr(1_000)),
        Box::new(MessageIntegrity::new_short_term_integrity_with_provider(
            password.to_owned(),
            provider.crypto(),
        )),
        Box::new(FINGERPRINT),
    ];
    message.build(&setters).unwrap();
    message.raw
}

async fn reply(socket: &UdpSocket, wait: Duration) -> Option<Vec<u8>> {
    let mut buffer = [0; 1500];
    let (len, _) = tokio::time::timeout(wait, socket.recv_from(&mut buffer))
        .await
        .ok()?
        .unwrap();
    Some(buffer[..len].to_vec())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_check_from_a_new_address_naming_an_unknown_link_is_dropped() {
    let address = SocketAddr::from(([127, 0, 0, 1], free_udp_port()));
    let endpoint = endpoint_on(address);
    let first = Browser::offer().await;
    let second = Browser::offer().await;
    let (_, _first_link) = endpoint
        .accept(ClientKey::new("a"), &first.offer)
        .await
        .unwrap();
    let (answer, _second_link) = endpoint
        .accept(ClientKey::new("b"), &second.offer)
        .await
        .unwrap();
    let ufrag = sdp_attribute(&answer.sdp, "ice-ufrag");
    let password = sdp_attribute(&answer.sdp, "ice-pwd");
    let remote_ufrag = sdp_attribute(&second.offer, "ice-ufrag");
    let stranger = UdpSocket::bind("127.0.0.1:0").await.unwrap();

    let unknown = binding_request(&format!("unknown:{remote_ufrag}"), password);
    stranger.send_to(&unknown, address).await.unwrap();
    assert_eq!(reply(&stranger, Duration::from_secs(1)).await, None);

    let known = binding_request(&format!("{ufrag}:{remote_ufrag}"), password);
    stranger.send_to(&known, address).await.unwrap();
    assert!(
        reply(&stranger, common::WAIT).await.is_some(),
        "the dropped check claimed nothing, so the link it names answers"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn dropping_the_endpoint_closes_its_links_and_frees_its_port() {
    let address = SocketAddr::from(([127, 0, 0, 1], free_udp_port()));
    let endpoint = endpoint_on(address);
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;
    browser.send(b"hello").await;
    assert_eq!(link.recv().await.unwrap(), b"hello");

    drop(endpoint);

    let closed = tokio::time::timeout(common::WAIT, link.recv()).await;
    assert_eq!(closed, Ok(None), "the link outlived its endpoint");
    assert!(browser.closed().await, "the browser's channel stayed open");
    let rebound = tokio::time::timeout(common::WAIT, async {
        loop {
            if std::net::UdpSocket::bind(address).is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(rebound.is_ok(), "the endpoint's port stayed bound");
}
