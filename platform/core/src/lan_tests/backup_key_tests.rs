//! NEM-461: the Home's Backup key (ADR-0050). Owner Access Clients hold it,
//! Member Access Clients never do, and a change to who is an Owner makes a
//! new generation. Driven through Core's sealed request handler on a Local
//! link and over the Relay.
//!
//! These tests need the isolated test PostgreSQL
//! (`CAPABILITY_TEST_DATABASE_URL`), as the other database tests do.

use chrono::Utc;
use serde_json::{Value, json};

use super::fixture::{CONTROLLER_ID, Client, Home, body_of, code, done, identity_body, pair};
use super::local_link_handler_tests::{
    keep_recovery_key, kept_settings, pair_keeping_reply_key, spellings, try_recover,
};
use super::local_pairing_tests::token;
use super::routing_tests::{FakeConvex, drain, routed_home};
use super::system_status_tests::{Household, household};
use nemu_home::backup_key::{self, BackupKeyHeader, SuppliedBackupKey};
use nemu_home::pairing::claim;
use nemu_home::relay_crypto::hpke;
use nemu_home::relay_crypto::recovery_key::RecoveryKey;
use nemu_home::relay_crypto::wire::b64url_decode_32;
use nemu_relay::handler::RequestPath;

/// The Backup key as an Access Client holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HeldKey {
    generation: u64,
    private_key: [u8; 32],
}

/// `getBackupKey` on a Local link: the key, or Core's refusal.
async fn try_backup_key(home: &Home, client: &Client) -> Result<HeldKey, Value> {
    let reply = home.ask(client, json!({ "type": "getBackupKey" })).await;
    if reply["type"] != "backupKey" {
        return Err(reply);
    }
    let body = body_of(reply, "backupKey");
    let private_key = b64url_decode_32(body["privateKey"].as_str().unwrap()).unwrap();
    let public_key = b64url_decode_32(body["publicKey"].as_str().unwrap()).unwrap();
    assert_eq!(hpke::public_key(&private_key), public_key, "{body}");
    Ok(HeldKey {
        generation: body["generation"].as_u64().unwrap(),
        private_key,
    })
}

async fn backup_key(home: &Home, client: &Client) -> HeldKey {
    try_backup_key(home, client).await.expect("the Backup key")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_access_client_holds_the_backup_key_and_a_member_one_never_does() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;

    let held = backup_key(&home, &owner).await;
    assert_eq!(held.generation, 1);
    // It is the Home's one key: asking again gives the same one.
    assert_eq!(backup_key(&home, &owner).await, held);

    let refused = try_backup_key(&home, &member).await.unwrap_err();
    assert_eq!(code(&refused), "owner_required", "{refused}");

    // Relay envelopes are sealed end to end (NEM-63): Convex carries only
    // ciphertext, so an Owner away from home gets the key over the Relay
    // too, and a Member doesn't.
    let over_relay = home
        .ask_over_relay(&owner, json!({ "type": "getBackupKey" }))
        .await;
    assert_eq!(body_of(over_relay, "backupKey")["generation"], 1);
    let refused = home
        .ask_over_relay(&member, json!({ "type": "getBackupKey" }))
        .await;
    assert_eq!(code(&refused), "owner_required", "{refused}");
}

async fn set_role(home: &Home, by: &Client, of: &Client, role: &str) -> Value {
    home.ask(
        by,
        json!({ "type": "setMemberRole", "memberId": of.membership_id, "role": role }),
    )
    .await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_promoted_member_gets_the_backup_key_and_a_demoted_owner_loses_the_next_one() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let first = backup_key(&home, &owner).await;

    // Only an Owner changes roles.
    let refused = set_role(&home, &member, &member, "owner").await;
    assert_eq!(code(&refused), "owner_required", "{refused}");
    assert!(try_backup_key(&home, &member).await.is_err());

    // Becoming an Owner gives the Account's Access Clients the Backup key.
    let promoted = set_role(&home, &owner, &member, "owner").await;
    assert_eq!(body_of(promoted, "member")["member"]["role"], "owner");
    assert_eq!(backup_key(&home, &member).await, first);

    // Demoting that Owner makes the next generation, which only the
    // remaining Owner's Access Clients receive.
    let demoted = set_role(&home, &owner, &member, "member").await;
    assert_eq!(body_of(demoted, "member")["member"]["role"], "member");
    let refused = try_backup_key(&home, &member).await.unwrap_err();
    assert_eq!(code(&refused), "owner_required", "{refused}");
    let next = backup_key(&home, &owner).await;
    assert_eq!(next.generation, first.generation + 1);
    assert_ne!(next.private_key, first.private_key);

    // The last Owner can't be demoted.
    let last = set_role(&home, &owner, &owner, "member").await;
    assert_eq!(code(&last), "last_owner", "{last}");
    let unknown = set_role(&home, &owner, &member, "admin").await;
    assert_eq!(code(&unknown), "invalid_role", "{unknown}");
    assert_eq!(backup_key(&home, &owner).await, next);
}

/// A Household with a second Owner, and the Backup key both hold.
async fn two_owners() -> (Household, Client, HeldKey) {
    let household = household().await;
    household
        .home
        .member(Some("owner-2"), "owner2@example.com", "owner", "active")
        .await;
    let second = pair(
        &household.home,
        83,
        identity_body("owner-2", "owner2@example.com"),
    )
    .await;
    let held = backup_key(&household.home, &household.owner).await;
    assert_eq!(backup_key(&household.home, &second).await, held);
    (household, second, held)
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn removing_an_owner_or_revoking_their_access_client_makes_a_generation_they_never_get() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let triggers = [
        "another Owner removes them",
        "they leave the Home",
        "another Owner revokes their Access Client",
        "they revoke their own Access Client",
    ];
    for trigger in triggers {
        let (Household { home, owner, .. }, second, held) = two_owners().await;
        let generations = home.state.backup_keys.subscribe();
        let reply = match trigger {
            "another Owner removes them" => {
                home.ask(
                    &owner,
                    json!({ "type": "removeMember", "memberId": second.membership_id }),
                )
                .await
            }
            "they leave the Home" => home.ask(&second, json!({ "type": "leaveHome" })).await,
            "another Owner revokes their Access Client" => {
                home.ask(
                    &owner,
                    json!({ "type": "revokeAccessClient", "accessClientId": second.access_client_id }),
                )
                .await
            }
            _ => home.ask(&second, json!({ "type": "revokeCurrent" })).await,
        };
        assert!(done(&reply), "{trigger}: {reply}");

        let next = backup_key(&home, &owner).await;
        assert_eq!(next.generation, held.generation + 1, "{trigger}");
        assert_ne!(next.private_key, held.private_key, "{trigger}");
        // Cloud backup hears about the new generation.
        assert_eq!(
            *generations.borrow(),
            Some(u32::try_from(next.generation).unwrap()),
            "{trigger}"
        );
        // The removed Access Client can't ask for it.
        let refused = try_backup_key(&home, &second).await.unwrap_err();
        assert!(!refused.to_string().contains("privateKey"), "{trigger}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_leaving_or_losing_an_access_client_keeps_the_backup_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let held = backup_key(&home, &owner).await;
    let revoked = home
        .ask(
            &owner,
            json!({ "type": "revokeAccessClient", "accessClientId": member.access_client_id }),
        )
        .await;
    assert!(done(&revoked), "{revoked}");
    let removed = home
        .ask(
            &owner,
            json!({ "type": "removeMember", "memberId": member.membership_id }),
        )
        .await;
    assert!(done(&removed), "{removed}");
    assert_eq!(backup_key(&home, &owner).await, held);
}

/// `replaceRecoveryKey` on `path`: the new Recovery Key as shown, or Core's
/// refusal.
async fn try_replace_on(
    home: &Home,
    path: RequestPath,
    client: &Client,
    request_id: &str,
) -> Result<String, Value> {
    let reply = home
        .ask_as(
            path,
            client,
            request_id,
            json!({ "type": "replaceRecoveryKey" }),
        )
        .await;
    if reply["type"] != "recoveryKey" {
        return Err(reply);
    }
    let shown = body_of(reply, "recoveryKey")["recoveryKey"]
        .as_str()
        .unwrap()
        .to_string();
    RecoveryKey::parse(&shown).expect("a Recovery Key as the Owner writes it down");
    Ok(shown)
}

async fn replace(home: &Home, client: &Client) -> String {
    try_replace_on(home, home.link(), client, &uuid::Uuid::new_v4().to_string())
        .await
        .expect("a new Recovery Key")
}

fn owner_token() -> String {
    token("owner-1", "owner@example.com")
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_replaces_the_recovery_key_on_a_local_link_and_the_old_one_stops_recovering() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household {
        home,
        owner,
        member,
        ..
    } = household().await;
    let old = keep_recovery_key(&home).await;

    let request_id = uuid::Uuid::new_v4().to_string();
    let member_refused = try_replace_on(&home, home.link(), &member, &request_id)
        .await
        .unwrap_err();
    assert_eq!(code(&member_refused), "owner_required", "{member_refused}");
    let relay_refused = try_replace_on(&home, RequestPath::RELAY, &owner, &request_id)
        .await
        .unwrap_err();
    assert_eq!(
        code(&relay_refused),
        "unsupported_action",
        "{relay_refused}"
    );

    let request_id = uuid::Uuid::new_v4().to_string();
    let new = try_replace_on(&home, home.link(), &owner, &request_id)
        .await
        .expect("a new Recovery Key");
    assert_ne!(
        RecoveryKey::parse(&new).unwrap().as_bytes(),
        RecoveryKey::parse(&old).unwrap().as_bytes()
    );

    // It is shown once: a retry of the same request doesn't send it again.
    let retried = try_replace_on(&home, home.link(), &owner, &request_id)
        .await
        .unwrap_err();
    assert_eq!(code(&retried), "recovery_key_not_resent", "{retried}");

    // NEM-475: the replacement is audited once, naming the Owner and the
    // Access Client that made it, and the record never carries the key.
    let records = home.audit_records().await;
    let replaced: Vec<&Value> = records
        .iter()
        .filter(|record| {
            record["kind"] == "recovery_key_replacement"
                && record["detail"]["accessClientId"] == owner.access_client_id.as_str()
        })
        .collect();
    assert_eq!(replaced.len(), 1, "{records:#?}");
    assert_eq!(replaced[0]["actorUserId"], "owner-1", "{records:#?}");
    assert!(
        replaced[0]["detail"]["accessClientLabel"].is_string(),
        "{records:#?}"
    );
    let compact = |key: &str| key.replace(['-', ' '], "");
    assert!(
        !compact(&replaced[0].to_string()).contains(&compact(&new)),
        "{records:#?}"
    );

    // Only the new one authorizes Owner recovery now.
    let wrong = try_recover(&home, &old, 91, &owner_token())
        .await
        .unwrap_err();
    assert!(wrong.get("client").is_some(), "{wrong}");
    let recovered = try_recover(&home, &new, 92, &owner_token())
        .await
        .expect("the new Recovery Key recovers the Owner");
    assert_eq!(recovered["membershipId"], owner.membership_id.as_str());
}

/// NEM-145 follow-up: a Home claimed before there were Recovery Keys has
/// none, and replacing it makes its first.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_of_a_home_without_a_recovery_key_makes_its_first_one() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    let unavailable = try_recover(
        &home,
        &RecoveryKey::generate().to_display(),
        93,
        &owner_token(),
    )
    .await
    .unwrap_err();
    assert_eq!(code(&unavailable), "recovery_unavailable", "{unavailable}");

    let first = replace(&home, &owner).await;
    try_recover(&home, &first, 94, &owner_token())
        .await
        .expect("the first Recovery Key recovers the Owner");
}

/// NEM-145 follow-up: when the claim's reply, the only one that carries the
/// Recovery Key, never reaches the Owner, they pair again as the Owner and
/// replace it.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_whose_claim_reply_was_lost_replaces_the_recovery_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = routed_home().await;
    claim::open_on_boot(&home.state.db, CONTROLLER_ID, Utc::now())
        .await
        .unwrap()
        .expect("first boot opens the window");
    let (claimed, _lost) = pair_keeping_reply_key(&home, 95, &owner_token()).await;
    assert_eq!(claimed["outcome"], "paired", "{claimed}");

    let owner = pair(&home, 96, identity_body("owner-1", "owner@example.com")).await;
    assert_eq!(
        owner.membership_id,
        claimed["membershipId"].as_str().unwrap()
    );
    let replaced = replace(&home, &owner).await;
    try_recover(&home, &replaced, 97, &owner_token())
        .await
        .expect("the replacement recovers the Owner");
}

async fn restore_key(
    home: &Home,
    header: &BackupKeyHeader,
    supplied: Option<SuppliedBackupKey>,
) -> Result<[u8; 32], String> {
    backup_key::restore_key(&home.state, header, supplied)
        .await
        .map(|key| *key.as_bytes())
        .map_err(|error| error.code)
}

/// Wipes the Controller's Backup keys, as on hardware that never held them.
async fn wipe_backup_keys(home: &Home) {
    use diesel::prelude::*;
    let conn = home.state.db.get().await.unwrap();
    conn.interact(|conn| diesel::delete(nemu_db::schema::backup_keys::table).execute(conn))
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_backup_opens_with_cores_own_key_or_else_an_owners_key_or_the_recovery_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    let old = keep_recovery_key(&home).await;
    let before = backup_key::header_for_new_backup(&home.state)
        .await
        .unwrap()
        .expect("a claimed Home has a Backup key");
    let new = replace(&home, &owner).await;
    let after = backup_key::header_for_new_backup(&home.state)
        .await
        .unwrap()
        .unwrap();
    let held = backup_key(&home, &owner).await;
    assert_eq!(u64::from(after.generation), held.generation);
    assert_eq!(after.public_key, hpke::public_key(&held.private_key));

    // This Controller holds the generation, so it needs no key.
    assert_eq!(restore_key(&home, &after, None).await, Ok(held.private_key));

    // Hardware that doesn't hold it needs one.
    wipe_backup_keys(&home).await;
    assert_eq!(
        restore_key(&home, &after, None).await,
        Err("backup_key_required".into())
    );
    let from_phone = SuppliedBackupKey::FromAccessClient(held.private_key);
    assert_eq!(
        restore_key(&home, &after, Some(from_phone)).await,
        Ok(held.private_key)
    );
    let wrong = SuppliedBackupKey::FromAccessClient([3; 32]);
    assert_eq!(
        restore_key(&home, &after, Some(wrong)).await,
        Err("wrong_backup_key".into())
    );

    // The new Recovery Key unwraps the current Backup key; the old one
    // doesn't, though it still opens backups made before the replacement.
    assert_eq!(
        restore_key(
            &home,
            &after,
            Some(SuppliedBackupKey::RecoveryKey(new.clone()))
        )
        .await,
        Ok(held.private_key)
    );
    assert_eq!(
        restore_key(
            &home,
            &after,
            Some(SuppliedBackupKey::RecoveryKey(old.clone()))
        )
        .await,
        Err("wrong_recovery_key".into())
    );
    assert!(
        restore_key(&home, &before, Some(SuppliedBackupKey::RecoveryKey(old)))
            .await
            .is_ok()
    );
    assert_eq!(
        restore_key(
            &home,
            &after,
            Some(SuppliedBackupKey::RecoveryKey("not a key".into()))
        )
        .await,
        Err("invalid_recovery_key".into())
    );
}

/// P2 (NEM-461): after the Recovery Key is replaced, the old one never
/// unwraps the current Backup key, even from a header made before the
/// replacement: the replacement starts a new generation.
#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_old_recovery_key_never_unwraps_the_current_backup_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let Household { home, owner, .. } = household().await;
    let old = keep_recovery_key(&home).await;
    let before = backup_key::header_for_new_backup(&home.state)
        .await
        .unwrap()
        .unwrap();

    replace(&home, &owner).await;

    let current = backup_key(&home, &owner).await;
    assert_eq!(
        u64::from(before.generation) + 1,
        current.generation,
        "replacing the Recovery Key starts a generation"
    );
    wipe_backup_keys(&home).await;
    let unwrapped = restore_key(&home, &before, Some(SuppliedBackupKey::RecoveryKey(old)))
        .await
        .expect("the old Recovery Key opens backups made before");
    assert_ne!(unwrapped, current.private_key);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn convex_never_receives_the_backup_key_or_anything_from_the_recovery_key() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let home = routed_home().await;
    let convex = FakeConvex::for_home(&home);
    home.member(Some("owner-1"), "owner@example.com", "owner", "active")
        .await;
    home.member(Some("owner-2"), "owner2@example.com", "owner", "active")
        .await;
    let owner = pair(&home, 81, identity_body("owner-1", "owner@example.com")).await;
    let second = pair(&home, 83, identity_body("owner-2", "owner2@example.com")).await;

    let first = backup_key(&home, &owner).await;
    let shown = replace(&home, &owner).await;
    let removed = home
        .ask(
            &owner,
            json!({ "type": "removeMember", "memberId": second.membership_id }),
        )
        .await;
    assert!(done(&removed), "{removed}");
    let rotated = backup_key(&home, &owner).await;
    drain(&home, &convex).await;

    let recovery_key = RecoveryKey::parse(&shown).unwrap();
    let mut secrets = vec![shown.clone(), shown.replace('-', "")];
    secrets.extend(spellings(recovery_key.as_bytes()));
    secrets.extend(spellings(recovery_key.backup_wrap_key().expose_for_test()));
    // Nor does the Controller keep the Recovery Key or what unwraps.
    let kept = kept_settings(&home).await;
    for secret in &secrets {
        assert!(
            !kept.contains(secret.as_str()),
            "the Controller keeps {secret}"
        );
    }
    secrets.extend(spellings(recovery_key.owner_recovery_secret().as_bytes()));
    secrets.extend(spellings(&recovery_key.backup_wrap_key().public_key()));
    secrets.extend(spellings(&first.private_key));
    secrets.extend(spellings(&rotated.private_key));
    let sent_to_convex = format!("{:?}", convex.received());
    assert!(!convex.received().is_empty());
    for secret in &secrets {
        assert!(
            !sent_to_convex.contains(secret.as_str()),
            "Convex received {secret}"
        );
    }
}
