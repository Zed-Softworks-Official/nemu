use serde_json::{Value, json};

use super::fixture::{body_of, code};
use super::home_backup_tests::{Backups, backups};

async fn listed_backups(backups: &Backups) -> Value {
    body_of(
        backups
            .home
            .ask(&backups.owner, json!({ "type": "listBackups" }))
            .await,
        "backups",
    )
}

fn down(backups: Backups) -> Backups {
    let Backups {
        mut home,
        owner,
        member,
        archiver,
    } = backups;
    home.state.cache = nemu_home::test_support::down_cache();
    Backups {
        home: home.rebuilt(),
        owner,
        member,
        archiver,
    }
}

async fn a_saved_backup_is_listed_until_it_is_deleted(backups: &Backups) {
    assert_eq!(listed_backups(backups).await["localBackups"], json!([]));

    let (_, last) = backups.save().await;

    let record = last["backup"].clone();
    assert_eq!(
        listed_backups(backups).await["localBackups"],
        json!([record])
    );
    let deleted = backups
        .home
        .ask(
            &backups.owner,
            json!({ "type": "deleteLocalBackup", "backupId": record["id"] }),
        )
        .await;
    assert_eq!(code(&deleted), "", "{deleted}");
    assert_eq!(listed_backups(backups).await["localBackups"], json!([]));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_saved_local_backup_is_listed_on_the_next_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    a_saved_backup_is_listed_until_it_is_deleted(&backups().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn local_backups_are_saved_and_listed_while_the_cache_is_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    a_saved_backup_is_listed_until_it_is_deleted(&down(backups().await)).await;
}

async fn demoting_an_owner_lists_the_rotated_backup_key(backups: &Backups) {
    let key = backups
        .home
        .ask(&backups.owner, json!({ "type": "getBackupKey" }))
        .await;
    assert_eq!(code(&key), "", "{key}");
    let before = listed_backups(backups).await["keyGeneration"]
        .as_u64()
        .unwrap();
    for role in ["owner", "member"] {
        let changed = backups
            .home
            .ask(
                &backups.owner,
                json!({
                    "type": "setMemberRole",
                    "memberId": backups.member.membership_id,
                    "role": role,
                }),
            )
            .await;
        assert_eq!(code(&changed), "", "{changed}");
    }

    assert_eq!(
        listed_backups(backups).await["keyGeneration"],
        before + 1,
        "demoting an Owner rotates the Backup key"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rotated_backup_key_is_listed_on_the_next_request() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    demoting_an_owner_lists_the_rotated_backup_key(&backups().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_rotated_backup_key_is_listed_while_the_cache_is_down() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    demoting_an_owner_lists_the_rotated_backup_key(&down(backups().await)).await;
}
