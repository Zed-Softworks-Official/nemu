mod common;

use std::time::Duration;

use common::{Browser, loopback_endpoint, loopback_endpoint_with};
use nemu_local_link::{ClientKey, EndpointConfig, Error};

#[tokio::test(flavor = "multi_thread")]
async fn a_client_may_hold_only_so_many_links_at_once() {
    let endpoint = loopback_endpoint_with(EndpointConfig {
        max_links_per_client: 2,
        ..EndpointConfig::default()
    });
    let offer = || async { Browser::offer().await.offer };

    let first = endpoint
        .accept(ClientKey::new("a"), &offer().await)
        .await
        .unwrap();
    let _second = endpoint
        .accept(ClientKey::new("a"), &offer().await)
        .await
        .unwrap();
    let third = endpoint
        .accept(ClientKey::new("a"), &offer().await)
        .await
        .err();
    assert!(matches!(third, Some(Error::TooManyLinks)), "{third:?}");

    endpoint
        .accept(ClientKey::new("b"), &offer().await)
        .await
        .expect("another client has its own limit");

    drop(first);
    endpoint
        .accept(ClientKey::new("a"), &offer().await)
        .await
        .expect("a closed link frees its place");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_that_receives_nothing_for_too_long_closes_and_frees_its_place() {
    let endpoint = loopback_endpoint_with(EndpointConfig {
        max_links_per_client: 1,
        idle_timeout: Duration::from_millis(1500),
        ..EndpointConfig::default()
    });
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;

    for _ in 0..5 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        browser.send(b"still here").await;
        assert_eq!(link.recv().await.unwrap(), b"still here");
    }

    let closed = tokio::time::timeout(common::WAIT, link.recv()).await;
    assert_eq!(closed, Ok(None), "the link closed");
    assert!(browser.closed().await, "the browser saw its channel close");
    endpoint
        .accept(ClientKey::new("a"), &Browser::offer().await.offer)
        .await
        .expect("an idle-closed link frees its place");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_over_the_size_limit_closes_the_link() {
    let endpoint = loopback_endpoint_with(EndpointConfig {
        max_message_bytes: 100_000,
        ..EndpointConfig::default()
    });
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;

    browser.send(&[7; 100_000]).await;
    assert_eq!(link.recv().await.unwrap().len(), 100_000);

    browser.send(&[7; 100_001]).await;
    let closed = tokio::time::timeout(common::WAIT, link.recv()).await;
    assert_eq!(closed, Ok(None), "the link closed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_that_never_connects_closes_and_frees_its_place() {
    let endpoint = loopback_endpoint_with(EndpointConfig {
        max_links_per_client: 1,
        connect_timeout: Duration::from_millis(1500),
        ..EndpointConfig::default()
    });
    let browser = Browser::offer().await;
    let (_answer, mut link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();

    let closed = tokio::time::timeout(common::WAIT, link.recv()).await;
    assert_eq!(closed, Ok(None), "the link closed");
    endpoint
        .accept(ClientKey::new("a"), &Browser::offer().await.offer)
        .await
        .expect("a link that never connected frees its place");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_short_idle_timeout_does_not_close_a_link_before_it_connects() {
    let endpoint = loopback_endpoint_with(EndpointConfig {
        idle_timeout: Duration::from_millis(500),
        connect_timeout: common::WAIT,
        ..EndpointConfig::default()
    });
    let mut browser = Browser::offer().await;
    let (answer, mut link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(1500)).await;
    browser.accept_answer(&answer.sdp).await;
    browser.send(b"late but here").await;
    assert_eq!(link.recv().await.unwrap(), b"late but here");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_whose_reader_falls_behind_still_answers_and_closes_on_time() {
    let endpoint = loopback_endpoint();
    let mut browser = Browser::offer().await;
    let (answer, link) = endpoint
        .accept(ClientKey::new("a"), &browser.offer)
        .await
        .unwrap();
    browser.accept_answer(&answer.sdp).await;

    // More than the link queues, none of them read.
    for i in 0..100 {
        browser.send(format!("message {i}").as_bytes()).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;

    let sent = tokio::time::timeout(common::WAIT, link.send(b"still driven")).await;
    assert!(
        matches!(sent, Ok(Ok(()))),
        "the link still sends while its reader is behind: {sent:?}"
    );
    assert_eq!(browser.recv().await, b"still driven");

    drop(endpoint);
    assert!(browser.closed().await, "the link closed with its endpoint");
    drop(link);
}
