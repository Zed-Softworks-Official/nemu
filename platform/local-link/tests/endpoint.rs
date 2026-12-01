mod common;

use common::{Browser, loopback_endpoint};
use nemu_local_link::{CandidateKind, ClientKey};

#[tokio::test(flavor = "multi_thread")]
async fn a_browser_and_the_endpoint_exchange_messages_both_ways() {
    let endpoint = loopback_endpoint();
    let mut browser = Browser::offer().await;

    let (answer, mut link) = endpoint
        .accept(ClientKey::new("client-a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;

    browser.send(b"hello controller").await;
    assert_eq!(link.recv().await.unwrap(), b"hello controller");

    link.send(b"hello browser").await.unwrap();
    assert_eq!(browser.recv().await, b"hello browser");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_larger_than_64_kb_arrives_whole_both_ways() {
    let endpoint = loopback_endpoint();
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("client-a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;
    let large: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();

    browser.send(&large).await;
    assert_eq!(link.recv().await.unwrap(), large);

    link.send(&large).await.unwrap();
    assert_eq!(browser.recv().await, large);

    link.send(b"").await.unwrap();
    assert_eq!(browser.recv().await, b"");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_answer_offers_only_host_candidates() {
    let endpoint = loopback_endpoint();
    let browser = Browser::offer().await;

    let (answer, _link) = endpoint
        .accept(ClientKey::new("client-a"), &browser.offer)
        .await
        .unwrap();

    let candidates: Vec<&str> = answer
        .sdp
        .lines()
        .filter(|line| line.starts_with("a=candidate:"))
        .collect();
    assert!(!candidates.is_empty(), "no candidates in {}", answer.sdp);
    for candidate in candidates {
        assert!(candidate.contains(" typ host"), "{candidate}");
        assert!(!candidate.contains(".local "), "{candidate}");
    }
    assert!(
        answer
            .sdp
            .contains(&format!("a=fingerprint:{}", answer.fingerprint))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_on_a_lan_host_route_reports_itself_as_one() {
    let endpoint = loopback_endpoint();
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("client-a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;
    browser.send(b"ping").await;
    link.recv().await.unwrap();

    let route = link.route().await.expect("a connected link has a route");

    assert_eq!(route.local.kind, CandidateKind::Host);
    assert!(route.local.address.ip().is_loopback());
    assert!(route.remote.address.ip().is_loopback());
    assert!(route.is_lan_host_route());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_browser_offering_only_an_mdns_name_still_connects_on_a_lan_host_route() {
    let endpoint = loopback_endpoint();
    let mut browser = Browser::offer().await;
    let offer = browser.offer_hiding_addresses();
    assert!(offer.contains(".local "), "{offer}");
    assert!(!offer.contains("127.0.0.1 "), "{offer}");

    let (answer, mut link) = endpoint
        .accept(ClientKey::new("client-a"), &offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;
    browser.send(b"hello from a hidden address").await;
    assert_eq!(link.recv().await.unwrap(), b"hello from a hidden address");

    let route = link.route().await.expect("a connected link has a route");
    assert_eq!(route.remote.kind, CandidateKind::PeerReflexive);
    assert!(route.is_lan_host_route());
}
