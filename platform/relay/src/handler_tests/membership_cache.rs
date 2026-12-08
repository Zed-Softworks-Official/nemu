use super::*;

async fn ask(home: &Home, client: &mut Client, action: Value) -> Value {
    let sent = client.seal(&Uuid::new_v4().to_string(), action);
    home.exchange(client, &sent).await
}

async fn ask_locally(home: &Home, client: &mut Client, action: Value) -> Value {
    let sent = client.seal(&Uuid::new_v4().to_string(), action);
    home.exchange_on(home.local_link(), client, &sent).await
}

fn ok(reply: &Value) {
    assert!(reply.get("error").is_none(), "{reply}");
    assert_ne!(reply["ok"], false, "{reply}");
}

async fn members(home: &Home, client: &mut Client) -> Vec<(String, String, String)> {
    let reply = ask(home, client, json!({ "type": "listMembers" })).await;
    assert_eq!(reply["type"], "members", "{reply}");
    let mut members: Vec<_> = reply["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|member| {
            (
                member["email"].as_str().unwrap().to_string(),
                member["role"].as_str().unwrap().to_string(),
                member["status"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    members.sort();
    members
}

fn row(email: &str, role: &str, status: &str) -> (String, String, String) {
    (email.to_string(), role.to_string(), status.to_string())
}

async fn member_id(home: &Home, client: &mut Client, email: &str) -> String {
    let reply = ask(home, client, json!({ "type": "listMembers" })).await;
    reply["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["email"] == email)
        .unwrap_or_else(|| panic!("{email} is a Member: {reply}"))["id"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn access_clients(home: &Home, client: &mut Client) -> Vec<Value> {
    let reply = ask(home, client, json!({ "type": "listAccessClients" })).await;
    assert_eq!(reply["type"], "accessClients", "{reply}");
    reply["accessClients"].as_array().unwrap().clone()
}

async fn access_client_ids(home: &Home, client: &mut Client) -> Vec<String> {
    let mut ids: Vec<String> = access_clients(home, client)
        .await
        .iter()
        .map(|access_client| access_client["id"].as_str().unwrap().to_string())
        .collect();
    ids.sort();
    ids
}

fn sorted(ids: &[&str]) -> Vec<String> {
    let mut ids: Vec<String> = ids.iter().map(ToString::to_string).collect();
    ids.sort();
    ids
}

async fn members_change_on_invites_role_changes_and_removals(home: &Home) {
    let mut owner = home.client("user_owner", "owner", 1).await;
    assert_eq!(
        members(home, &mut owner).await,
        [row("user_owner@example.com", "owner", "active")]
    );

    ok(&ask(
        home,
        &mut owner,
        json!({ "type": "inviteMember", "email": "guest@example.com" }),
    )
    .await);
    assert_eq!(
        members(home, &mut owner).await,
        [
            row("guest@example.com", "member", "pending"),
            row("user_owner@example.com", "owner", "active"),
        ]
    );

    let guest = member_id(home, &mut owner, "guest@example.com").await;
    ok(&ask(
        home,
        &mut owner,
        json!({ "type": "setMemberRole", "memberId": guest, "role": "owner" }),
    )
    .await);
    assert_eq!(
        members(home, &mut owner).await,
        [
            row("guest@example.com", "owner", "pending"),
            row("user_owner@example.com", "owner", "active"),
        ]
    );

    ok(&ask(
        home,
        &mut owner,
        json!({ "type": "removeMember", "memberId": guest }),
    )
    .await);
    assert_eq!(
        members(home, &mut owner).await,
        [row("user_owner@example.com", "owner", "active")]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn members_are_read_fresh_after_invites_role_changes_and_removals() {
    let _home = test_support::HOME_TABLES.lock().await;
    members_change_on_invites_role_changes_and_removals(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn members_are_read_and_written_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    members_change_on_invites_role_changes_and_removals(&home).await;
}

async fn a_member_who_leaves_is_gone_from_both_lists(home: &Home) {
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    assert_eq!(
        access_client_ids(home, &mut owner).await,
        sorted(&[&owner.id, &member.id])
    );
    assert_eq!(members(home, &mut owner).await.len(), 2);

    ok(&ask(home, &mut member, json!({ "type": "leaveHome" })).await);

    assert_eq!(
        members(home, &mut owner).await,
        [row("user_owner@example.com", "owner", "active")]
    );
    assert_eq!(
        access_client_ids(home, &mut owner).await,
        [owner.id.clone()]
    );
    let refused = ask(home, &mut member, json!({ "type": "getSession" })).await;
    assert_ne!(refused["type"], "session", "{refused}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_who_leaves_is_gone_from_members_and_access_clients() {
    let _home = test_support::HOME_TABLES.lock().await;
    a_member_who_leaves_is_gone_from_both_lists(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_leaves_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    a_member_who_leaves_is_gone_from_both_lists(&home).await;
}

async fn a_revoked_access_client_is_refused_and_unlisted(home: &Home) {
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let mut tablet = home.client("user_tablet", "member", 3).await;
    let session = ask(home, &mut member, json!({ "type": "getSession" })).await;
    assert_eq!(session["type"], "session", "{session}");
    assert_eq!(
        members(home, &mut member).await.len(),
        3,
        "the member's Membership and the lists are warm"
    );
    assert_eq!(
        access_client_ids(home, &mut owner).await,
        sorted(&[&owner.id, &member.id, &tablet.id])
    );

    ok(&ask(
        home,
        &mut owner,
        json!({ "type": "revokeAccessClient", "accessClientId": member.id }),
    )
    .await);
    let refused = ask(home, &mut member, json!({ "type": "getSession" })).await;
    assert_ne!(refused["type"], "session", "{refused}");
    assert_eq!(
        access_client_ids(home, &mut owner).await,
        sorted(&[&owner.id, &tablet.id])
    );

    ok(&ask(home, &mut tablet, json!({ "type": "revokeCurrent" })).await);
    let refused = ask(home, &mut tablet, json!({ "type": "listMembers" })).await;
    assert_ne!(refused["type"], "members", "{refused}");
    assert_eq!(
        access_client_ids(home, &mut owner).await,
        [owner.id.clone()]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_revoked_access_client_is_refused_while_the_cache_is_warm() {
    let _home = test_support::HOME_TABLES.lock().await;
    a_revoked_access_client_is_refused_and_unlisted(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_revoked_access_client_is_refused_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    a_revoked_access_client_is_refused_and_unlisted(&home).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_access_client_seen_for_the_first_time_shows_when_it_was_seen() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let mut member = home.client("user_member", "member", 2).await;
    let last_seen = |listed: &[Value], id: &str| {
        listed
            .iter()
            .find(|access_client| access_client["id"] == id)
            .unwrap()["lastSeenAt"]
            .clone()
    };
    let before = access_clients(&home, &mut owner).await;
    assert_eq!(last_seen(&before, &member.id), Value::Null);

    ask(&home, &mut member, json!({ "type": "getSession" })).await;

    let after = access_clients(&home, &mut owner).await;
    assert!(last_seen(&after, &member.id).is_string(), "{after:?}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_paired_access_client_is_listed_on_the_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    assert_eq!(
        access_client_ids(&home, &mut owner).await,
        [owner.id.clone()]
    );

    let membership = find_member_by_user_id(&home.state().home.db, "user_owner")
        .await
        .unwrap()
        .unwrap();
    let paired = nemu_home::pairing::exchange::bind_access_client(
        &home.state().home,
        &membership,
        "tablet",
        SigningKey::from_bytes(&[9; 32]).verifying_key().to_bytes(),
        hpke::public_key(&[109; 32]),
        json!("test"),
    )
    .await
    .unwrap();

    assert_eq!(
        access_client_ids(&home, &mut owner).await,
        sorted(&[&owner.id, &paired.access_client_id.to_string()])
    );
}

async fn a_demoted_owner_loses_owner_requests(home: &Home) {
    let mut first = home.client("user_first", "owner", 1).await;
    let mut second = home.client("user_second", "owner", 2).await;
    let invite =
        |n: u8| json!({ "type": "inviteMember", "email": format!("guest{n}@example.com") });
    ok(&ask(home, &mut second, invite(1)).await);
    let session = ask(home, &mut second, json!({ "type": "getSession" })).await;
    assert_eq!(session["role"], "owner", "{session}");
    assert_eq!(members(home, &mut second).await.len(), 3);

    let second_id = member_id(home, &mut first, "user_second@example.com").await;
    ok(&ask(
        home,
        &mut first,
        json!({ "type": "setMemberRole", "memberId": second_id, "role": "member" }),
    )
    .await);

    let refused = ask(home, &mut second, invite(2)).await;
    assert_eq!(error_code(&refused), "owner_required", "{refused}");
    let session = ask(home, &mut second, json!({ "type": "getSession" })).await;
    assert_eq!(session["role"], "member", "{session}");
    assert!(members(home, &mut first).await.contains(&row(
        "user_second@example.com",
        "member",
        "active"
    )));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_demoted_owner_is_refused_owner_requests_while_the_cache_is_warm() {
    let _home = test_support::HOME_TABLES.lock().await;
    a_demoted_owner_loses_owner_requests(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_demoted_owner_is_refused_owner_requests_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    a_demoted_owner_loses_owner_requests(&home).await;
}

async fn home_settings_are_read_after_each_change(home: &Home) {
    test_support::clear_home_timezone_and_location(&home.state().home.db).await;
    test_support::execute_sql(
        &home.state().home.db,
        "DELETE FROM settings WHERE key IN ('matter_wifi_ssid', 'matter_wifi_password')".into(),
    )
    .await;
    let mut owner = home.client("user_owner", "owner", 1).await;

    let timezone = ask(home, &mut owner, json!({ "type": "getHomeTimezone" })).await;
    assert_eq!(timezone["timezone"], Value::Null, "{timezone}");
    let set = ask(
        home,
        &mut owner,
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    )
    .await;
    assert_eq!(set["timezone"], "Europe/London", "{set}");
    let timezone = ask(home, &mut owner, json!({ "type": "getHomeTimezone" })).await;
    assert_eq!(timezone, set);

    let location = ask(home, &mut owner, json!({ "type": "getHomeLocation" })).await;
    assert_eq!(location["location"], Value::Null, "{location}");
    let set = ask(
        home,
        &mut owner,
        json!({ "type": "setHomeLocation", "latitude": 51.5, "longitude": -0.12 }),
    )
    .await;
    assert_eq!(set["location"]["latitude"], 51.5, "{set}");
    let location = ask(home, &mut owner, json!({ "type": "getHomeLocation" })).await;
    assert_eq!(location, set);
    let cleared = ask(home, &mut owner, json!({ "type": "clearHomeLocation" })).await;
    let location = ask(home, &mut owner, json!({ "type": "getHomeLocation" })).await;
    assert_eq!(location["location"], Value::Null, "{location}");
    assert_eq!(location, cleared);

    let wifi = ask_locally(home, &mut owner, json!({ "type": "getMatterWifi" })).await;
    assert_eq!(wifi["configured"], false, "{wifi}");
    let saved = ask_locally(
        home,
        &mut owner,
        json!({ "type": "saveMatterWifi", "wifiSsid": "attic", "wifiPassword": "hunter22" }),
    )
    .await;
    assert_eq!(saved["networkName"], "attic", "{saved}");
    let wifi = ask_locally(home, &mut owner, json!({ "type": "getMatterWifi" })).await;
    assert_eq!(wifi, saved);
    let saved = ask_locally(
        home,
        &mut owner,
        json!({ "type": "saveMatterWifi", "wifiSsid": "cellar", "wifiPassword": "hunter33" }),
    )
    .await;
    let wifi = ask_locally(home, &mut owner, json!({ "type": "getMatterWifi" })).await;
    assert_eq!(wifi["networkName"], "cellar", "{wifi}");
    assert_eq!(wifi, saved);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn home_timezone_location_and_matter_wifi_are_read_fresh_after_each_change() {
    let _home = test_support::HOME_TABLES.lock().await;
    home_settings_are_read_after_each_change(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_cache_keeps_the_matter_wifi_name_but_never_its_password() {
    let _home = test_support::HOME_TABLES.lock().await;
    let valkey = std::sync::Arc::new(test_support::MemoryCache::default());
    let port = valkey.clone();
    let home = Home::configured(|home| home.cache = test_support::cache_over(port)).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    ask_locally(
        &home,
        &mut owner,
        json!({ "type": "saveMatterWifi", "wifiSsid": "attic", "wifiPassword": "hunter22" }),
    )
    .await;

    let wifi = ask_locally(&home, &mut owner, json!({ "type": "getMatterWifi" })).await;

    assert_eq!(wifi["networkName"], "attic", "{wifi}");
    assert!(valkey.holds("attic"));
    let stored = nemu_home::identity::read_setting(&home.state().home.db, "matter_wifi_password")
        .await
        .unwrap()
        .unwrap();
    assert!(!valkey.holds(&stored));
    assert!(!valkey.holds("hunter22"));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn home_settings_are_read_and_written_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    home_settings_are_read_after_each_change(&home).await;
}

async fn power_meters(home: &Home) -> (Uuid, Uuid) {
    let (grid, solar) = (Uuid::new_v4(), Uuid::new_v4());
    let tag = Uuid::new_v4().simple();
    test_support::execute_sql(
        &home.state().home.db,
        format!(
            "DELETE FROM home_meter_designation_periods;
             INSERT INTO capability_identities (
                 id, protocol, device_external_id, component_path, kind,
                 physical_scope_kind, physical_scope_component_id
             ) VALUES
                 ('{grid}', 'zigbee', 'grid-{tag}', '{{}}', 'power', 'device', ''),
                 ('{solar}', 'zigbee', 'solar-{tag}', '{{}}', 'power', 'device', '');"
        ),
    )
    .await;
    (grid, solar)
}

async fn the_home_meter_is_read_after_each_designation(home: &Home) {
    let (grid, solar) = power_meters(home).await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let designated = |reply: &Value| reply["designation"]["powerCapabilityId"].clone();

    let read = ask(
        home,
        &mut owner,
        json!({ "type": "getHomeMeterDesignation" }),
    )
    .await;
    assert_eq!(read["designation"], Value::Null, "{read}");

    for meter in [grid, solar] {
        let set = ask(
            home,
            &mut owner,
            json!({ "type": "designateHomeMeter", "powerCapabilityId": meter }),
        )
        .await;
        assert_eq!(designated(&set), json!(meter), "{set}");
        let read = ask(
            home,
            &mut owner,
            json!({ "type": "getHomeMeterDesignation" }),
        )
        .await;
        assert_eq!(designated(&read), json!(meter), "{read}");
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_home_meter_designation_is_read_fresh_after_it_changes() {
    let _home = test_support::HOME_TABLES.lock().await;
    the_home_meter_is_read_after_each_designation(&Home::new().await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_home_meter_is_designated_and_read_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::configured(|home| home.cache = test_support::down_cache()).await;
    the_home_meter_is_read_after_each_designation(&home).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_approved_access_client_is_listed_on_the_next_read_while_the_cache_is_warm() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::new().await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let member = home.client("user_member", "member", 2).await;
    let labels = |listed: &[Value]| {
        let mut labels: Vec<String> = listed
            .iter()
            .map(|access_client| access_client["label"].as_str().unwrap().to_string())
            .collect();
        labels.sort();
        labels
    };
    assert_eq!(
        access_client_ids(&home, &mut owner).await,
        sorted(&[&owner.id, &member.id])
    );
    let approval =
        test_support::request_approval(&home.state().home, "user_member", "tablet", 7).await;

    let approved = ask(
        &home,
        &mut owner,
        json!({
            "type": "decideAccessClientApproval",
            "approvalId": approval,
            "decision": "approve",
        }),
    )
    .await;
    assert_eq!(approved["approval"]["state"], "approved", "{approved}");

    assert_eq!(
        labels(&access_clients(&home, &mut owner).await),
        ["phone", "phone", "tablet"]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn removing_the_home_meter_device_clears_the_designation_on_the_next_read() {
    let _home = test_support::HOME_TABLES.lock().await;
    let home = Home::with_commands(Arc::new(RecordingMatter::default())).await;
    let external_id = format!("0xmeter{}", Uuid::new_v4().simple());
    let device = home
        .state()
        .home
        .registry
        .upsert_from_join(
            &home.state().home,
            nemu_home::devices::Protocol::Zigbee,
            &external_id,
            "Grid meter",
            None,
            None,
        )
        .await
        .unwrap();
    let meter = Uuid::new_v4();
    test_support::execute_sql(
        &home.state().home.db,
        format!(
            "DELETE FROM home_meter_designation_periods;
             INSERT INTO capability_identities (
                 id, protocol, device_external_id, component_path, kind,
                 physical_scope_kind, physical_scope_component_id
             ) VALUES ('{meter}', 'zigbee', '{external_id}', '{{}}', 'power', 'device', '');"
        ),
    )
    .await;
    let mut owner = home.client("user_owner", "owner", 1).await;
    let designation = async |owner: &mut Client| {
        let read = ask(&home, owner, json!({ "type": "getHomeMeterDesignation" })).await;
        read["designation"]["powerCapabilityId"].clone()
    };
    ok(&ask(
        &home,
        &mut owner,
        json!({ "type": "designateHomeMeter", "powerCapabilityId": meter }),
    )
    .await);
    assert_eq!(designation(&mut owner).await, json!(meter));

    ok(&ask(
        &home,
        &mut owner,
        json!({ "type": "removeDevice", "deviceId": device.id }),
    )
    .await);

    assert_eq!(designation(&mut owner).await, Value::Null);
}
