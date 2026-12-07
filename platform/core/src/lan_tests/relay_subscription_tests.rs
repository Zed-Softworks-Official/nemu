
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;

use super::fake_convex::{FakeConvex, eventually, hanging};
use super::fixture::{Home, identity_body, open, pair};
use nemu_relay::live::ConvexLive;
use nemu_relay::{RelayState, spawn_relay_loop};

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_convex_that_never_answers_the_subscription_is_polled_over_http() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 82, identity_body("owner-1", "owner@example.com")).await;
    let convex = FakeConvex::start(&home).await;
    let (sealed, keys) = home
        .seal(&owner, json!({ "type": "getSystemStatus" }))
        .await;
    convex.mail(&sealed);
    let link = convex
        .link(&home)
        .with_live(Arc::new(ConvexLive::new(&hanging().await)));

    let started = Instant::now();
    spawn_relay_loop(RelayState::new(home.state.clone(), Some(link)), None);

    eventually("a reply over HTTP", || !convex.replies().is_empty()).await;
    assert!(started.elapsed() < Duration::from_secs(15));
    let reply = open(&owner, &sealed, &keys, &convex.replies()[0]);
    assert_eq!(reply["type"], "systemStatus", "{reply}");
}
