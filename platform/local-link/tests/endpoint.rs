mod common;

use common::{Browser, loopback_endpoint};
use nemu_local_link::ClientKey;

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
