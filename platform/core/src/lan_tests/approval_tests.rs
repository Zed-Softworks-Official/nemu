//! Access Client approval (ADR-0039, NEM-166), on a Local link and over the
//! Relay: an existing Member's new Access Client asks for approval, waits on
//! a Local link, and receives its Access grant once another
//! Access Client of its Membership, or an Owner, approves.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use ed25519_dalek::SigningKey;
use serde_json::{Value, json};
use uuid::Uuid;

use super::fixture::{CONTROLLER_ID, Client, Home, code, new_keys};
use super::local_pairing_tests::{refused, seal, send, start, token};
use nemu_home::pairing::access_clients::{AccessClientInput, insert_access_client};
use nemu_home::pairing::approvals::{APPROVAL_TTL, MAX_PENDING_PER_MEMBERSHIP};
use nemu_home::relay_crypto::cpace::PartyKeys;
use nemu_home::relay_crypto::grant::verify_grant;
use nemu_home::relay_crypto::wire::b64url_decode;

/// An Access Client already paired to `member`.
async fn approver(home: &Home, member: Uuid, seed: u8) -> Client {
    let (signing, keys) = new_keys(seed);
    let id = Uuid::new_v4();
    insert_access_client(
        &home.state.db,
        AccessClientInput {
            id,
            member_id: member,
            label: "old phone".into(),
            signing_key: keys.signing_key,
            encryption_key: keys.encryption_key,
        },
        None,
    )
    .await
    .unwrap();
    Client {
        signing,
        keys,
        access_client_id: id.to_string(),
        membership_id: member.to_string(),
        grant: String::new(),
        pinned: home.controller_keys(),
    }
}

/// A Home with an Owner and a Member, each with one Access Client.
struct Household {
    home: Home,
    owner: Uuid,
    member: Uuid,
    owner_client: Client,
    member_client: Client,
}

async fn household() -> Household {
    let home = Home::new().await;
    let owner = home
        .member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let owner_client = approver(&home, owner, 1).await;
    let member_client = approver(&home, member, 2).await;
    Household {
        home,
        owner,
        member,
        owner_client,
        member_client,
    }
}

/// A new Access Client that asked for approval.
struct Waiting {
    signing: SigningKey,
    keys: PartyKeys,
    approval_id: String,
}

/// Pairs fresh keys for the Account; it must wait for approval.
async fn request(home: &Home, seed: u8, user_id: &str, email: &str) -> Waiting {
    try_request(home, seed, user_id, email).await.unwrap()
}

async fn try_request(home: &Home, seed: u8, user_id: &str, email: &str) -> Result<Waiting, String> {
    let (signing, keys) = new_keys(seed);
    let started = start(home).await;
    let body = send(
        home,
        &seal(&started, &signing, &keys, &token(user_id, email)),
    )
    .await?;
    assert_eq!(body["outcome"], "awaitingApproval");
    assert!(body.get("grant").is_none(), "no grant before approval");
    let approval_id = body["approvalId"].as_str().unwrap().to_string();
    // 256 random bits: the waiting client's only credential.
    assert_eq!(b64url_decode(&approval_id).unwrap().len(), 32);
    let expires_at = chrono::DateTime::parse_from_rfc3339(body["expiresAt"].as_str().unwrap())
        .unwrap()
        .with_timezone(&chrono::Utc);
    let ttl = expires_at - home.state.approvals.now();
    assert!(ttl <= APPROVAL_TTL && ttl > APPROVAL_TTL - chrono::Duration::seconds(30));
    Ok(Waiting {
        signing,
        keys,
        approval_id,
    })
}

/// The approval request's status, as the waiting Access Client reads it on
/// a Local link, without the reply's `type`.
async fn status(home: &Home, waiting: &Waiting) -> Value {
    let mut body = read_status(home, &waiting.approval_id).await;
    assert_eq!(body["type"], "approvalStatus", "{body}");
    body.as_object_mut().unwrap().remove("type");
    body
}

async fn read_status(home: &Home, approval_id: &str) -> Value {
    home.handshake(json!({ "type": "getApprovalStatus", "approvalId": approval_id }))
        .await
}

async fn list(home: &Home, client: &Client) -> Vec<Value> {
    let body = home
        .ask(client, json!({ "type": "listAccessClientApprovals" }))
        .await;
    assert_eq!(body["type"], "accessClientApprovals", "{body}");
    body["approvals"].as_array().unwrap().clone()
}

async fn decide(
    home: &Home,
    client: &Client,
    approval_id: &str,
    decision: &str,
) -> Result<Value, String> {
    let body = home
        .ask(
            client,
            json!({
                "type": "decideAccessClientApproval",
                "approvalId": approval_id,
                "decision": decision,
            }),
        )
        .await;
    if body["type"] != "accessClientApproval" {
        return Err(code(&body).to_string());
    }
    Ok(body["approval"].clone())
}

/// The approved Access Client, from its status, checked like the client
/// checks it.
async fn collect(home: &Home, waiting: &Waiting, membership: Uuid) -> Client {
    let body = status(home, waiting).await;
    assert_eq!(body["state"], "approved", "{body}");
    assert_eq!(body["controllerId"], CONTROLLER_ID);
    assert_eq!(body["membershipId"], membership.to_string());
    let pinned = home.controller_keys();
    let grant = verify_grant(
        body["grant"].as_str().unwrap(),
        CONTROLLER_ID,
        &pinned.signing_key,
    )
    .unwrap();
    assert_eq!(grant.access_client_id, body["accessClientId"]);
    assert_eq!(grant.membership_id, membership.to_string());
    assert_eq!(
        (grant.signing_key, grant.encryption_key),
        (waiting.keys.signing_key, waiting.keys.encryption_key)
    );
    Client {
        signing: waiting.signing.clone(),
        keys: waiting.keys,
        access_client_id: grant.access_client_id,
        membership_id: grant.membership_id,
        grant: body["grant"].as_str().unwrap().to_string(),
        pinned,
    }
}

/// This Membership's approval records for `action`. The Audit log outlives
/// each test's Home, so records are matched by Membership.
fn approval_records<'a>(records: &'a [Value], action: &str, member: Uuid) -> Vec<&'a Value> {
    records
        .iter()
        .filter(|record| {
            record["kind"] == "access_client_approval"
                && record["detail"]["action"] == action
                && record["detail"]["memberId"] == member.to_string()
        })
        .collect()
}

/// The approval ID is a credential; the Audit log never holds it.
fn assert_no_approval_id(records: &[Value], waiting: &Waiting) {
    let text = serde_json::to_string(records).unwrap();
    assert!(!text.contains(&waiting.approval_id));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_approves_their_new_access_client_over_lan() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let mut events = home.state.approvals.subscribe();

    let waiting = request(home, 10, "member-1", "member@example.com").await;
    let pending = status(home, &waiting).await;
    assert_eq!(pending["state"], "pending");
    assert!(pending["expiresAt"].is_string());
    // Nothing the waiting keys seal is answered yet.
    let unbound = Client {
        signing: waiting.signing.clone(),
        keys: waiting.keys,
        access_client_id: Uuid::new_v4().to_string(),
        membership_id: String::new(),
        grant: String::new(),
        pinned: home.controller_keys(),
    };
    let refused_unbound = home.ask(&unbound, json!({ "type": "getSession" })).await;
    assert_eq!(code(&refused_unbound), "unknown_access_client");

    // The request is a live event and in the Member's list.
    let event = events.recv().await.unwrap();
    assert_eq!(event.approval_id, waiting.approval_id);
    assert_eq!(event.state, "pending");
    let listed = list(home, &household.member_client).await;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["approvalId"], waiting.approval_id);
    assert_eq!(listed[0]["membershipId"], household.member.to_string());
    assert_eq!(listed[0]["email"], "member@example.com");
    assert_eq!(listed[0]["label"], "new phone");
    assert_eq!(listed[0]["state"], "pending");

    let approved = decide(
        home,
        &household.member_client,
        &waiting.approval_id,
        "approve",
    )
    .await
    .unwrap();
    assert_eq!(approved["state"], "approved");
    assert_eq!(events.recv().await.unwrap().state, "approved");
    assert!(list(home, &household.member_client).await.is_empty());

    // The new Access Client collects its grant and its requests answer.
    let paired = collect(home, &waiting, household.member).await;
    assert_eq!(
        home.ask(&paired, json!({ "type": "getSession" })).await,
        json!({ "type": "session", "role": "member", "features": ["automations"] })
    );
    // A decided request can't be decided again.
    assert_eq!(
        decide(home, &household.member_client, &waiting.approval_id, "deny")
            .await
            .err(),
        refused("approval_not_pending")
    );

    // Requested, approved and paired are audited, with the approver.
    let records = home.audit_records().await;
    let requested = approval_records(&records, "approval_requested", household.member);
    assert_eq!(requested.len(), 1);
    assert_eq!(requested[0]["actorUserId"], "member-1");
    assert_eq!(requested[0]["detail"]["label"], "new phone");
    let approved = approval_records(&records, "approval_approved", household.member);
    assert_eq!(approved.len(), 1);
    assert_eq!(approved[0]["actorUserId"], "member-1");
    assert_eq!(
        approved[0]["detail"]["approverAccessClientId"],
        household.member_client.access_client_id
    );
    assert_eq!(
        approved[0]["detail"]["accessClientId"],
        paired.access_client_id
    );
    assert_eq!(
        approved[0]["detail"]["approvalRef"],
        requested[0]["detail"]["approvalRef"]
    );
    let pair = records
        .iter()
        .find(|record| {
            record["detail"]["action"] == "pair"
                && record["detail"]["accessClientId"] == paired.access_client_id
        })
        .expect("a pairing record");
    assert_eq!(pair["kind"], "access_client_paired");
    assert_eq!(
        pair["detail"]["method"]["approval"]["approverAccessClientId"],
        household.member_client.access_client_id
    );
    assert_no_approval_id(&records, &waiting);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_lists_and_approves_over_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let waiting = request(home, 11, "member-1", "member@example.com").await;
    let relay = &household.member_client;

    let listed = home
        .ask_over_relay(relay, json!({ "type": "listAccessClientApprovals" }))
        .await;
    assert_eq!(listed["type"], "accessClientApprovals");
    assert_eq!(listed["approvals"][0]["approvalId"], waiting.approval_id);

    let decided = home
        .ask_over_relay(
            relay,
            json!({
                "type": "decideAccessClientApproval",
                "approvalId": waiting.approval_id,
                "decision": "approve",
            }),
        )
        .await;
    assert_eq!(decided["type"], "accessClientApproval", "{decided}");
    assert_eq!(decided["approval"]["state"], "approved");

    collect(home, &waiting, household.member).await;
    let records = home.audit_records().await;
    assert_eq!(
        approval_records(&records, "approval_approved", household.member)[0]["detail"]["approverAccessClientId"],
        household.member_client.access_client_id
    );

    // A refusal over Relay carries the same code as on a Local link.
    let again = home
        .ask_over_relay(
            relay,
            json!({
                "type": "decideAccessClientApproval",
                "approvalId": waiting.approval_id,
                "decision": "deny",
            }),
        )
        .await;
    assert_eq!(again["error"]["code"], "approval_not_pending");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_denied_request_and_an_expired_one_get_no_grant() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let approver = &household.member_client;

    let denied = request(home, 12, "member-1", "member@example.com").await;
    let body = decide(home, approver, &denied.approval_id, "deny")
        .await
        .unwrap();
    assert_eq!(body["state"], "denied");
    assert_eq!(status(home, &denied).await, json!({ "state": "denied" }));

    let expiring = request(home, 13, "member-1", "member@example.com").await;
    home.state
        .approvals
        .advance(APPROVAL_TTL - chrono::Duration::seconds(1));
    assert_eq!(status(home, &expiring).await["state"], "pending");
    home.state.approvals.advance(chrono::Duration::seconds(2));
    assert_eq!(status(home, &expiring).await, json!({ "state": "expired" }));
    assert!(list(home, approver).await.is_empty());
    assert_eq!(
        decide(home, approver, &expiring.approval_id, "approve")
            .await
            .err(),
        refused("approval_not_pending")
    );

    // Neither got an Access Client: fresh requests with the same keys work.
    request(home, 12, "member-1", "member@example.com").await;

    let records = home.audit_records().await;
    let denials = approval_records(&records, "approval_denied", household.member);
    assert_eq!(denials.len(), 1);
    assert_eq!(denials[0]["actorUserId"], "member-1");
    assert_eq!(
        denials[0]["detail"]["approverAccessClientId"],
        household.member_client.access_client_id
    );
    // Expiry is audited once, however often the request is read.
    let expiries = approval_records(&records, "approval_expired", household.member);
    assert_eq!(expiries.len(), 1);
    assert_eq!(
        expiries[0]["detail"]["memberId"],
        household.member.to_string()
    );
    assert!(approval_records(&records, "approval_approved", household.member).is_empty());
    assert_no_approval_id(&records, &denied);
    assert_no_approval_id(&records, &expiring);

    // An unknown ID reads as not found.
    let unknown = read_status(home, "not-an-approval").await;
    assert_eq!(code(&unknown), "approval_not_found", "{unknown}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_approves_for_a_member_who_cannot_decide_for_another() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;
    let other = home
        .member(Some("member-2"), "other@example.com", "member", "active")
        .await;
    let other_client = approver(home, other, 3).await;

    let waiting = request(home, 14, "member-1", "member@example.com").await;
    let others_own = request(home, 15, "member-2", "other@example.com").await;

    // Another Membership neither sees nor decides it.
    let others = list(home, &other_client).await;
    let ids: Vec<_> = others.iter().map(|a| a["approvalId"].clone()).collect();
    assert_eq!(ids, vec![json!(others_own.approval_id)]);
    assert_eq!(
        decide(home, &other_client, &waiting.approval_id, "approve")
            .await
            .err(),
        refused("approval_not_found")
    );
    // Nor can a Member decide another Membership's request.
    assert_eq!(
        decide(
            home,
            &household.member_client,
            &others_own.approval_id,
            "approve"
        )
        .await
        .err(),
        refused("approval_not_found")
    );
    assert_eq!(status(home, &waiting).await["state"], "pending");

    // An Owner's list covers every Membership, and an Owner may approve.
    let listed = list(home, &household.owner_client).await;
    let ids: Vec<_> = listed.iter().map(|a| a["approvalId"].clone()).collect();
    assert_eq!(
        ids,
        vec![json!(waiting.approval_id), json!(others_own.approval_id)]
    );
    decide(
        home,
        &household.owner_client,
        &waiting.approval_id,
        "approve",
    )
    .await
    .unwrap();
    collect(home, &waiting, household.member).await;

    let records = home.audit_records().await;
    let approved = approval_records(&records, "approval_approved", household.member);
    assert_eq!(approved[0]["actorUserId"], "owner-1");
    assert_eq!(
        approved[0]["detail"]["approverAccessClientId"],
        household.owner_client.access_client_id
    );
    assert_eq!(
        approved[0]["detail"]["approverMemberId"],
        household.owner.to_string()
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_membership_holds_at_most_three_pending_requests() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let home = &household.home;

    let mut pending = Vec::new();
    for seed in 0..MAX_PENDING_PER_MEMBERSHIP {
        pending.push(request(home, 20 + seed as u8, "member-1", "member@example.com").await);
    }
    assert_eq!(
        try_request(home, 30, "member-1", "member@example.com")
            .await
            .err(),
        refused("too_many_pending_approvals")
    );
    // The limit is per Membership.
    home.member(Some("member-2"), "other@example.com", "member", "active")
        .await;
    request(home, 31, "member-2", "other@example.com").await;

    // Deciding one frees a slot, and so does expiry.
    decide(
        home,
        &household.member_client,
        &pending[0].approval_id,
        "deny",
    )
    .await
    .unwrap();
    request(home, 32, "member-1", "member@example.com").await;
    assert!(
        try_request(home, 33, "member-1", "member@example.com")
            .await
            .is_err()
    );
    home.state
        .approvals
        .advance(APPROVAL_TTL + chrono::Duration::seconds(1));
    request(home, 33, "member-1", "member@example.com").await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn approvals_survive_a_restart() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let household = household().await;
    let waiting = request(&household.home, 40, "member-1", "member@example.com").await;

    // A new Core on the same database and keys.
    let mut state = super::fixture::app_state(household.home.state.db.clone());
    state.identity = household.home.state.identity.clone();
    let mut home = household.home;
    home.state = state;
    let home = home.rebuilt();

    assert_eq!(status(&home, &waiting).await["state"], "pending");
    decide(
        &home,
        &household.member_client,
        &waiting.approval_id,
        "approve",
    )
    .await
    .unwrap();
    collect(&home, &waiting, household.member).await;
}
