
use diesel::prelude::*;
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Home, code, done, identity_body, pair, try_pair};
use nemu_db::schema::{access_client_tombstones, members};
use nemu_home::pairing::tombstones::{
    ArchivedAccessClientTombstone, access_client_status, restore_tombstones_on,
};
use nemu_home::relay_crypto::envelope::AccessClientStatus;
use nemu_home::relay_crypto::grant::verify_grant;

fn get_session() -> Value {
    json!({ "type": "getSession" })
}

async fn status_of(home: &Home, access_client_id: &str) -> AccessClientStatus {
    access_client_status(&home.state.db, access_client_id)
        .await
        .unwrap()
}

async fn assert_keys_refused(home: &Home, seed: u8, fresh_seed: u8, identity: Value) {
    assert_eq!(
        try_pair(home, seed, identity.clone())
            .await
            .err()
            .as_deref(),
        Some("tombstoned_access_client")
    );
    pair(home, fresh_seed, identity).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_first_owners_grant_binds_its_keys_and_its_requests_answer_as_the_owner() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;

    let owner = pair(&home, 1, identity_body("owner-1", "owner@example.com")).await;

    let grant = verify_grant(&owner.grant, CONTROLLER_ID, &owner.pinned.signing_key).unwrap();
    assert_eq!(grant.access_client_id, owner.access_client_id);
    assert_eq!(grant.membership_id, owner.membership_id);
    assert_eq!(
        (grant.signing_key, grant.encryption_key),
        (owner.keys.signing_key, owner.keys.encryption_key)
    );
    assert_eq!(
        home.ask(&owner, get_session()).await,
        json!({ "type": "session", "role": "owner", "features": ["automations"] })
    );
    let members = home.ask(&owner, json!({ "type": "listMembers" })).await;
    assert_eq!(members["members"][0]["role"], "owner", "{members}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_role_is_looked_up_on_every_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let client = pair(&home, 7, identity_body("member-1", "member@example.com")).await;

    assert_eq!(
        home.ask(&client, get_session()).await,
        json!({ "type": "session", "role": "member", "features": ["automations"] })
    );
    let invite = json!({ "type": "inviteMember", "email": "friend@example.com" });
    let refused = home.ask(&client, invite.clone()).await;
    assert_eq!(code(&refused), "owner_required", "{refused}");

    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| {
        diesel::update(members::table.filter(members::user_id.eq("member-1")))
            .set(members::role.eq("owner"))
            .execute(conn)
    })
    .await
    .unwrap()
    .unwrap();

    assert_eq!(
        home.ask(&client, get_session()).await,
        json!({ "type": "session", "role": "owner", "features": ["automations"] })
    );
    let invited = home.ask(&client, invite).await;
    assert_eq!(invited["type"], "member", "{invited}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_revoked_access_client_is_refused_at_once() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 10, identity_body("owner-1", "owner@example.com")).await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 11, identity_body("member-1", "member@example.com")).await;
    let tablet = pair(&home, 12, identity_body("member-1", "member@example.com")).await;

    let listed = home
        .ask(&owner, json!({ "type": "listAccessClients" }))
        .await;
    let ids: Vec<&str> = listed["accessClients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|client| client["id"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&phone.access_client_id.as_str())
            && ids.contains(&owner.access_client_id.as_str())
    );
    let revoked = home
        .ask(
            &owner,
            json!({ "type": "revokeAccessClient", "accessClientId": tablet.access_client_id }),
        )
        .await;
    assert!(done(&revoked), "{revoked}");
    let refused = home.ask(&tablet, get_session()).await;
    assert_eq!(code(&refused), "tombstoned_access_client", "{refused}");

    assert!(done(
        &home.ask(&phone, json!({ "type": "revokeCurrent" })).await
    ));
    let refused = home.ask(&phone, get_session()).await;
    assert_eq!(code(&refused), "tombstoned_access_client", "{refused}");
    assert_eq!(
        home.ask(&owner, get_session()).await,
        json!({ "type": "session", "role": "owner", "features": ["automations"] })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn keys_already_bound_cannot_pair_again() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    pair(&home, 15, identity_body("owner-1", "owner@example.com")).await;
    assert_eq!(
        try_pair(&home, 15, identity_body("owner-1", "owner@example.com"))
            .await
            .err()
            .as_deref(),
        Some("access_client_keys_in_use")
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_an_access_client_tombstones_its_id_and_keys() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 40, identity_body("owner-1", "owner@example.com")).await;
    let phone = pair(&home, 41, identity_body("owner-1", "owner@example.com")).await;
    assert!(matches!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Active { signing_key } if signing_key == phone.keys.signing_key
    ));

    let revoked = home
        .ask(
            &owner,
            json!({ "type": "revokeAccessClient", "accessClientId": phone.access_client_id }),
        )
        .await;
    assert!(done(&revoked), "{revoked}");

    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
    let refused = home.ask(&phone, get_session()).await;
    assert_eq!(code(&refused), "tombstoned_access_client", "{refused}");
    assert_keys_refused(&home, 41, 42, identity_body("owner-1", "owner@example.com")).await;
    assert!(matches!(
        status_of(&home, &owner.access_client_id).await,
        AccessClientStatus::Active { .. }
    ));
    assert_eq!(
        status_of(&home, &uuid::Uuid::new_v4().to_string()).await,
        AccessClientStatus::Unknown
    );
    assert_eq!(
        status_of(&home, "not-a-uuid").await,
        AccessClientStatus::Unknown
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn revoking_the_current_access_client_tombstones_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 43, identity_body("owner-1", "owner@example.com")).await;
    assert!(done(
        &home.ask(&phone, json!({ "type": "revokeCurrent" })).await
    ));
    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
    assert_keys_refused(&home, 43, 44, identity_body("owner-1", "owner@example.com")).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn leaving_a_home_tombstones_every_access_client_of_the_membership() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 46, identity_body("member-1", "member@example.com")).await;
    let tablet = pair(&home, 47, identity_body("member-1", "member@example.com")).await;

    assert!(done(
        &home.ask(&phone, json!({ "type": "leaveHome" })).await
    ));
    for client in [&phone, &tablet] {
        assert_eq!(
            status_of(&home, &client.access_client_id).await,
            AccessClientStatus::Tombstoned
        );
        let refused = home.ask(client, get_session()).await;
        assert_eq!(code(&refused), "tombstoned_access_client", "{refused}");
    }

    home.member(None, "member@example.com", "member", "pending")
        .await;
    assert_keys_refused(
        &home,
        47,
        48,
        identity_body("member-1", "member@example.com"),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn removing_a_member_tombstones_its_access_clients() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let owner = pair(&home, 49, identity_body("owner-1", "owner@example.com")).await;
    let member = home
        .member(Some("member-1"), "member@example.com", "member", "active")
        .await;
    let phone = pair(&home, 50, identity_body("member-1", "member@example.com")).await;

    let removed = home
        .ask(
            &owner,
            json!({ "type": "removeMember", "memberId": member.to_string() }),
        )
        .await;
    assert!(done(&removed), "{removed}");
    assert_eq!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Tombstoned
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn tombstones_are_never_deleted_or_changed() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 51, identity_body("owner-1", "owner@example.com")).await;
    assert!(done(
        &home.ask(&phone, json!({ "type": "revokeCurrent" })).await
    ));

    let conn = home.state.db.get().await.unwrap();
    let (deleted, updated, count) = conn
        .interact(|conn| {
            let deleted = diesel::delete(access_client_tombstones::table).execute(conn);
            let updated = diesel::update(access_client_tombstones::table)
                .set(access_client_tombstones::revoked_at.eq(chrono::Utc::now()))
                .execute(conn);
            let count = access_client_tombstones::table
                .count()
                .get_result::<i64>(conn)
                .unwrap();
            (deleted.is_err(), updated.is_err(), count)
        })
        .await
        .unwrap();
    assert!(deleted && updated);
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn restoring_tombstones_never_brings_a_revoked_access_client_back() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let phone = pair(&home, 52, identity_body("owner-1", "owner@example.com")).await;
    let restored = ArchivedAccessClientTombstone {
        access_client_id: uuid::Uuid::new_v4(),
        signing_key: phone.keys.signing_key.to_vec(),
        encryption_key: phone.keys.encryption_key.to_vec(),
        revoked_at: chrono::Utc::now(),
    };
    let conn = home.state.db.get().await.unwrap();
    let archived = restored.clone();
    conn.interact(move |conn| {
        conn.transaction(|conn| {
            restore_tombstones_on(conn, std::slice::from_ref(&archived))?;
            restore_tombstones_on(conn, std::slice::from_ref(&archived))
        })
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        status_of(&home, &restored.access_client_id.to_string()).await,
        AccessClientStatus::Tombstoned
    );
    assert_ne!(
        status_of(&home, &phone.access_client_id).await,
        AccessClientStatus::Active {
            signing_key: phone.keys.signing_key
        }
    );
    let refused = home.ask(&phone, get_session()).await;
    assert_eq!(refused["ok"], json!(false), "{refused}");
    assert_keys_refused(&home, 52, 53, identity_body("owner-1", "owner@example.com")).await;
}
