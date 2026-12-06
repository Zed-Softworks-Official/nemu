//! The Claim window and the First-Owner claim (ADR-0039, NEM-165), through
//! Core's `identify`, pairing on a Local link, and the host's `claim`
//! commands.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use axum::http::StatusCode;
use chrono::{Duration, Utc};
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Home};
use super::local_pairing_tests::{refused, token, try_pair_signed};
use crate::cli::open_line;
use nemu_home::pairing::claim::{self, ClaimStatus, OpenOutcome};

async fn identify(home: &Home) -> Value {
    let (status, body) = home.call("GET", "/api/identify").await;
    assert_eq!(status, StatusCode::OK);
    body
}

async fn status_line(home: &Home) -> String {
    claim::status(&home.state.db, Utc::now())
        .await
        .unwrap()
        .to_string()
}

async fn open_from_host(home: &Home, at: chrono::DateTime<Utc>) -> chrono::DateTime<Utc> {
    match claim::open_from_host(&home.state.db, CONTROLLER_ID, at)
        .await
        .unwrap()
    {
        OpenOutcome::Opened { expires_at } => expires_at,
        other => panic!("expected the window to open, got {other:?}"),
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_first_account_on_the_lan_claims_the_home_while_its_window_is_open() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    // A Home whose window never opened is closed, and not claimable.
    assert!(status_line(&home).await.starts_with("closed: "));
    assert_eq!(identify(&home).await["claimable"], false);

    // First boot with no Members opens it for 30 minutes.
    let now = Utc::now();
    let expires_at = claim::open_on_boot(&home.state.db, CONTROLLER_ID, now)
        .await
        .unwrap()
        .expect("first boot opens the window");
    assert_eq!(expires_at, now + Duration::minutes(30));
    assert!(status_line(&home).await.starts_with("open until "));
    assert_eq!(identify(&home).await["claimable"], true);
    // A second boot leaves the open window as it is.
    assert_eq!(
        claim::open_on_boot(&home.state.db, CONTROLLER_ID, now + Duration::minutes(1))
            .await
            .unwrap(),
        None
    );

    // The first Account to pair becomes the Owner, and the window closes.
    let owner = try_pair_signed(&home, 90, &token("owner-1", "Owner@Example.com"))
        .await
        .expect("the first claim pairs");
    assert_eq!(status_line(&home).await, "claimed by owner@example.com");

    // The LAN learns only that the Home is no longer claimable.
    let identified = identify(&home).await;
    assert_eq!(identified["claimable"], false);
    assert!(!identified.to_string().contains("owner"));

    // A claimed Controller refuses any further claim.
    assert_eq!(
        try_pair_signed(&home, 91, &token("guest-1", "guest@example.com"))
            .await
            .err(),
        refused("not_a_member")
    );
    let reopened = claim::open_from_host(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap();
    assert_eq!(
        reopened,
        OpenOutcome::AlreadyClaimed(ClaimStatus::Claimed {
            email: Some("owner@example.com".into())
        })
    );
    assert_eq!(
        open_line(&reopened),
        (
            "claimed by owner@example.com: this Home is already claimed. An OS-level reset undoes a claim."
                .to_string(),
            1
        )
    );
    assert!(status_line(&home).await.starts_with("claimed by "));

    // The claim and its pairing are in the Audit log, under the Owner.
    let members = home.ask(&owner, json!({ "type": "listMembers" })).await;
    let members = members["members"].as_array().unwrap();
    assert_eq!(members.len(), 1);
    assert_eq!(members[0]["role"], "owner");
    assert_eq!(members[0]["status"], "active");
    assert_eq!(members[0]["userId"], "owner-1");
    assert_eq!(members[0]["id"], owner.membership_id);
    let records = home.audit_records().await;
    let claimed = records
        .iter()
        .find(|record| {
            record["kind"] == "claim_window" && record["detail"]["memberId"] == owner.membership_id
        })
        .expect("a claim record");
    assert_eq!(claimed["actorUserId"], "owner-1");
    assert_eq!(claimed["detail"]["action"], "first_owner_claim");
    assert_eq!(claimed["detail"]["email"], "owner@example.com");
    let paired = records
        .iter()
        .find(|record| {
            record["kind"] == "access_client_paired"
                && record["detail"]["accessClientId"] == owner.access_client_id
        })
        .expect("a pairing record");
    assert_eq!(paired["detail"]["method"], "first_owner_claim");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_window_closes_after_30_minutes_and_the_host_reopens_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    // Opened 31 minutes ago: expired, so a claim is refused.
    open_from_host(&home, Utc::now() - Duration::minutes(31)).await;
    assert!(status_line(&home).await.starts_with("closed: "));
    assert_eq!(identify(&home).await["claimable"], false);
    assert_eq!(
        try_pair_signed(&home, 92, &token("owner-1", "owner@example.com"))
            .await
            .err(),
        refused("claim_window_closed")
    );
    // A reboot doesn't reopen an expired window; only the host does.
    assert_eq!(
        claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
            .await
            .unwrap(),
        None
    );

    // Opened 29 minutes ago: still open.
    open_from_host(&home, Utc::now() - Duration::minutes(29)).await;
    assert_eq!(identify(&home).await["claimable"], true);

    // Reopened from the host now: open for 30 minutes, then claimed.
    let now = Utc::now();
    let expires_at = open_from_host(&home, now).await;
    assert_eq!(expires_at, now + Duration::minutes(30));
    assert_eq!(
        open_line(&OpenOutcome::Opened { expires_at }),
        (status_line(&home).await, 0)
    );
    try_pair_signed(&home, 93, &token("owner-1", "owner@example.com"))
        .await
        .expect("a claim in the reopened window pairs");

    // Each host reopen is audited.
    let records = home.audit_records().await;
    let opened = records
        .iter()
        .find(|record| {
            record["kind"] == "claim_window"
                && record["detail"]["action"] == "open_claim_window"
                && record["detail"]["expiresAt"]
                    == expires_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        })
        .expect("a host reopen record");
    assert_eq!(opened["detail"]["source"], "host");
    assert_eq!(opened["actorUserId"], Value::Null);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_reset_that_removes_every_member_reopens_the_window_on_boot() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap()
        .expect("first boot opens the window");
    try_pair_signed(&home, 94, &token("owner-1", "owner@example.com"))
        .await
        .expect("the claim pairs");

    // An OS-level reset removes the Home's Members and Access Clients but
    // not the claimed window; the next boot reopens it.
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        use diesel::prelude::*;
        diesel::delete(nemu_db::schema::access_clients::table).execute(conn)?;
        diesel::delete(nemu_db::schema::members::table).execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(status_line(&home).await, ClaimStatus::Closed.to_string());
    assert!(
        claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(identify(&home).await["claimable"], true);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_refused_bind_leaves_the_home_unclaimed_with_its_window_open() {
    use diesel::prelude::*;

    use nemu_home::account_proof::AccountIdentity;
    use nemu_home::pairing::exchange::AccessClientBinding;
    use nemu_home::pairing::signed::authorize_and_bind;

    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    open_from_host(&home, Utc::now()).await;

    // A revocation of these keys commits after `pair` checked them, so the
    // bind inside the claim's transaction finds their tombstone.
    let (_, keys) = super::fixture::new_keys(95);
    let conn = home.state.db.get().await.unwrap();
    conn.interact(move |conn| {
        diesel::insert_into(nemu_db::schema::access_client_tombstones::table)
            .values((
                nemu_db::schema::access_client_tombstones::access_client_id
                    .eq(uuid::Uuid::new_v4()),
                nemu_db::schema::access_client_tombstones::signing_key
                    .eq(keys.signing_key.to_vec()),
                nemu_db::schema::access_client_tombstones::encryption_key
                    .eq(keys.encryption_key.to_vec()),
            ))
            .execute(conn)
    })
    .await
    .unwrap()
    .unwrap();
    let refused_claim = authorize_and_bind(
        &home.state,
        AccountIdentity {
            subject: "owner-1".into(),
            email: "owner@example.com".into(),
            display_name: None,
        },
        AccessClientBinding {
            label: "new phone".into(),
            signing_key: keys.signing_key,
            encryption_key: keys.encryption_key,
        },
        &[0; 32],
    )
    .await
    .expect_err("tombstoned keys are refused");
    assert_eq!(refused_claim.code, "tombstoned_access_client");
    // Nor did the claim's Recovery Key: a retried claim makes the one the
    // Owner sees.
    assert_eq!(
        nemu_home::identity::read_setting(
            &home.state.db,
            nemu_home::pairing::recovery_key::OWNER_RECOVERY_SECRET_SETTING
        )
        .await
        .unwrap(),
        None
    );

    // Nothing of the claim committed: no Owner, and the window is open.
    assert!(status_line(&home).await.starts_with("open until "));
    assert_eq!(identify(&home).await["claimable"], true);
    assert_eq!(
        nemu_home::pairing::members::count_members(&home.state.db)
            .await
            .unwrap(),
        0
    );

    // The same Account claims the Home with fresh keys.
    try_pair_signed(&home, 96, &token("owner-1", "owner@example.com"))
        .await
        .expect("the claim pairs");
    assert_eq!(status_line(&home).await, "claimed by owner@example.com");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_unregistered_controller_hides_its_id_until_it_first_registers() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::unregistered().await;

    let before = identify(&home).await;
    let mut fields: Vec<_> = before.as_object().unwrap().keys().cloned().collect();
    fields.sort();
    assert_eq!(fields, ["name", "registered", "version"]);
    assert_eq!(before["registered"], false);

    claim::record_registration(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap();

    let after = identify(&home).await;
    assert_eq!(after["registered"], true);
    assert_eq!(after["controllerId"], CONTROLLER_ID);
    assert_eq!(after["claimable"], true);
}

/// Clients reach Core by its Controller ID over a Local link (ADR-0044), so
/// `identify` names no LAN hostname, even on a Home that kept one from when
/// Core served LAN TLS.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn identify_names_no_lan_hostname() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    nemu_home::identity::write_setting(
        &home.state.db,
        "tls_lan_hostname",
        "nemu-00000000feedbeef.lan.nemu.sh",
    )
    .await
    .unwrap();

    let identified = identify(&home).await;

    let mut fields: Vec<_> = identified.as_object().unwrap().keys().cloned().collect();
    fields.sort();
    assert_eq!(
        fields,
        ["claimable", "controllerId", "name", "registered", "version"]
    );
    assert!(
        !identified.to_string().contains("lan.nemu.sh"),
        "{identified}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_claim_window_opens_at_first_registration_and_runs_30_minutes_from_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::unregistered().await;
    let booted = Utc::now() - Duration::minutes(40);

    // Booting unregistered leaves the window closed, however long it waits.
    assert_eq!(
        claim::open_on_boot(&home.state.db, CONTROLLER_ID, booted)
            .await
            .unwrap(),
        None
    );
    assert!(status_line(&home).await.starts_with("closed: "));

    // Registration 40 minutes after boot opens it for 30 minutes from then.
    let registered = Utc::now();
    let expires_at = claim::record_registration(&home.state.db, CONTROLLER_ID, registered)
        .await
        .unwrap()
        .expect("first registration opens the window");
    assert_eq!(expires_at, registered + Duration::minutes(30));
    assert_eq!(identify(&home).await["claimable"], true);

    // Registering again, or rebooting, doesn't restart it.
    assert_eq!(
        claim::record_registration(
            &home.state.db,
            CONTROLLER_ID,
            registered + Duration::minutes(5)
        )
        .await
        .unwrap(),
        None
    );
    assert_eq!(
        claim::open_on_boot(
            &home.state.db,
            CONTROLLER_ID,
            registered + Duration::minutes(6)
        )
        .await
        .unwrap(),
        None
    );
    try_pair_signed(&home, 96, &token("owner-1", "owner@example.com"))
        .await
        .expect("a claim in the window pairs");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_host_cannot_open_the_claim_window_before_the_first_registration() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::unregistered().await;

    let outcome = claim::open_from_host(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap();

    assert_eq!(outcome, OpenOutcome::Unregistered);
    assert_eq!(open_line(&outcome).1, 1);
    assert!(status_line(&home).await.starts_with("closed: "));
    assert_eq!(identify(&home).await["registered"], false);
}
