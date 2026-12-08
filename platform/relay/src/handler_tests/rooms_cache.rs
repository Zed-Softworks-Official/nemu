use super::*;

async fn sorted_room_names(home: &Home, client: &mut Client, request_id: &str) -> Vec<String> {
    let sent = client.seal(request_id, json!({ "type": "getRooms" }));
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["type"], "rooms", "{reply}");
    let mut names: Vec<String> = reply["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .map(|room| room["name"].as_str().unwrap().to_string())
        .collect();
    names.sort();
    names
}

async fn create_room(home: &Home, client: &mut Client, request_id: &str, name: &str) -> String {
    let sent = client.seal(request_id, json!({ "type": "createRoom", "name": name }));
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["type"], "room", "{reply}");
    reply["room"]["id"].as_str().unwrap().to_string()
}

async fn rename_room(
    home: &Home,
    client: &mut Client,
    request_id: &str,
    room_id: &str,
    name: &str,
) {
    let sent = client.seal(
        request_id,
        json!({ "type": "updateRoom", "roomId": room_id, "name": name }),
    );
    let reply = home.exchange(client, &sent).await;
    assert_eq!(reply["room"]["name"], name, "{reply}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_renamed_room_is_read_with_its_new_name() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let kitchen = create_room(&home, &mut owner, "create", "Kitchen").await;
    assert_eq!(
        sorted_room_names(&home, &mut member, "before").await,
        ["Kitchen"]
    );

    rename_room(&home, &mut owner, "rename", &kitchen, "Galley").await;

    assert_eq!(
        sorted_room_names(&home, &mut member, "after").await,
        ["Galley"]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_created_room_is_read_on_the_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    create_room(&home, &mut owner, "first", "Kitchen").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "before").await,
        ["Kitchen"]
    );

    create_room(&home, &mut owner, "second", "Study").await;

    assert_eq!(
        sorted_room_names(&home, &mut owner, "after").await,
        ["Kitchen", "Study"]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_deleted_room_is_gone_and_its_assigned_device_moves_with_it() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let lamp = home
        .state()
        .home
        .registry
        .upsert_from_join(
            &home.state().home,
            nemu_home::devices::Protocol::Zigbee,
            &format!("lamp-{}", Uuid::new_v4()),
            "Lamp",
            None,
            None,
        )
        .await
        .unwrap()
        .id
        .to_string();
    let kitchen = create_room(&home, &mut owner, "kitchen", "Kitchen").await;
    let den = create_room(&home, &mut owner, "den", "Den").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "before").await,
        ["Den", "Kitchen"]
    );

    let sent = owner.seal(
        "assign",
        json!({ "type": "assignRoom", "deviceId": lamp, "roomId": den }),
    );
    let assigned = home.exchange(&owner, &sent).await;
    assert_eq!(assigned["device"]["roomId"], den.as_str(), "{assigned}");
    assert_eq!(
        sorted_room_names(&home, &mut owner, "assigned").await,
        ["Den", "Kitchen"]
    );

    let sent = owner.seal(
        "delete",
        json!({ "type": "deleteRoom", "roomId": den, "destinationRoomId": kitchen }),
    );
    let deleted = home.exchange(&owner, &sent).await;
    assert!(deleted.get("error").is_none(), "{deleted}");

    assert_eq!(
        sorted_room_names(&home, &mut owner, "after").await,
        ["Kitchen"]
    );
    let sent = owner.seal("device", json!({ "type": "getDevice", "deviceId": lamp }));
    let device = home.exchange(&owner, &sent).await;
    assert_eq!(device["device"]["roomId"], kitchen.as_str(), "{device}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn rooms_are_read_and_written_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    let mut owner = home.client("user_owner", "owner", 1).await;

    let kitchen = create_room(&home, &mut owner, "kitchen", "Kitchen").await;
    let den = create_room(&home, &mut owner, "den", "Den").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "created").await,
        ["Den", "Kitchen"]
    );
    rename_room(&home, &mut owner, "rename", &kitchen, "Galley").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "renamed").await,
        ["Den", "Galley"]
    );
    let sent = owner.seal(
        "delete",
        json!({ "type": "deleteRoom", "roomId": den, "destinationRoomId": null }),
    );
    let deleted = home.exchange(&owner, &sent).await;
    assert!(deleted.get("error").is_none(), "{deleted}");

    assert_eq!(
        sorted_room_names(&home, &mut owner, "deleted").await,
        ["Galley"]
    );
}

async fn rename_quietly(home: &Home, room_id: &str, name: &str) {
    test_support::execute_sql(
        &home.state().home.db,
        format!("UPDATE rooms SET name = '{name}' WHERE id = '{room_id}'"),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_missed_invalidation_stops_cached_reads_until_the_cache_is_cleared() {
    let _home = test_support::HOME_TABLES.lock().await;
    let valkey = Arc::new(test_support::MemoryCache::default());
    let port = valkey.clone();
    let home = Home::configured(|home| home.cache = test_support::cache_over(port)).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let kitchen = create_room(&home, &mut owner, "create", "Kitchen").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "warm").await,
        ["Kitchen"]
    );

    valkey.refuse_deletes();
    rename_room(&home, &mut owner, "rename", &kitchen, "Galley").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "while-dirty").await,
        ["Galley"],
        "the stale Room is still in the cache, so it must not be read"
    );

    valkey.heal();
    assert_eq!(
        sorted_room_names(&home, &mut owner, "healed").await,
        ["Galley"]
    );
    rename_quietly(&home, &kitchen, "Pantry").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "cached-again").await,
        ["Galley"],
        "once cleared, reads come from the cache again"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_cache_write_that_lands_after_its_timeout_is_never_read() {
    let _home = test_support::HOME_TABLES.lock().await;
    let valkey = Arc::new(test_support::MemoryCache::default());
    let port = valkey.clone();
    let home = Home::configured(|home| home.cache = test_support::cache_over(port)).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let kitchen = create_room(&home, &mut owner, "create", "Kitchen").await;

    valkey.delay_writes();
    assert_eq!(
        sorted_room_names(&home, &mut owner, "slow-write").await,
        ["Kitchen"]
    );
    rename_room(&home, &mut owner, "rename", &kitchen, "Galley").await;
    valkey.heal();

    assert_eq!(
        sorted_room_names(&home, &mut owner, "after-landing").await,
        ["Galley"],
        "the late write holds the Room from before the rename"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn starting_core_clears_what_the_cache_held() {
    let _home = test_support::HOME_TABLES.lock().await;
    let valkey: Arc<dyn nemu_home::cache::HomeCache> =
        Arc::new(test_support::MemoryCache::default());
    let port = Arc::clone(&valkey);
    let home = Home::configured(|home| home.cache = test_support::cache_over(port)).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let kitchen = create_room(&home, &mut owner, "create", "Kitchen").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "warm").await,
        ["Kitchen"]
    );
    rename_quietly(&home, &kitchen, "Pantry").await;
    assert_eq!(
        sorted_room_names(&home, &mut owner, "cached").await,
        ["Kitchen"],
        "a change Core didn't make, as a restore's, isn't seen until Core starts"
    );

    let mut restarted = test_support::home(home.state().home.db.clone(), CONTROLLER_ID);
    restarted.identity = home.state().home.identity.clone();
    restarted.cache = test_support::cache_over(valkey);
    let restarted = Home {
        mailbox: Mailbox {
            state: RelayState::new(restarted, None),
        },
    };

    assert_eq!(
        sorted_room_names(&restarted, &mut owner, "restarted").await,
        ["Pantry"]
    );
}
