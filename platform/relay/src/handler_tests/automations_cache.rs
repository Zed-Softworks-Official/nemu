use super::*;

async fn ask(home: &Home, client: &mut Client, request_id: &str, action: Value) -> Value {
    let sent = client.seal(request_id, action);
    let reply = home.exchange(client, &sent).await;
    assert!(reply.get("error").is_none(), "{request_id}: {reply}");
    reply
}

async fn lamp(home: &Home) -> String {
    let state = &home.state().home;
    let device = state
        .registry
        .upsert_from_join(
            state,
            nemu_home::devices::Protocol::Zigbee,
            &format!("lamp-{}", Uuid::new_v4()),
            "Lamp",
            Some(nemu_home::devices::DeviceType::Light),
            None,
        )
        .await
        .unwrap();
    state.state_cache.set_online(device.id, true);
    nemu_home::devices::record_state(state, &device, json!({ "state": "OFF" }), false).await;
    device.id.to_string()
}

struct Automations {
    home: Home,
    owner: Client,
    lamp: String,
}

async fn automations(home: Home) -> Automations {
    let mut owner = home.client("user_owner", "owner", 1).await;
    ask(
        &home,
        &mut owner,
        "first-timezone",
        json!({ "type": "setHomeTimezone", "timezone": "Europe/London" }),
    )
    .await;
    let lamp = lamp(&home).await;
    Automations { home, owner, lamp }
}

impl Automations {
    fn input(&self, name: &str, enabled: bool) -> Value {
        json!({
            "name": name,
            "enabled": enabled,
            "triggers": [{ "kind": "time", "time": "07:00", "weekdays": ["mon"] }],
            "conditions": [],
            "actions": [{ "deviceId": self.lamp, "payload": { "state": "ON" } }],
        })
    }

    async fn ask(&mut self, request_id: &str, action: Value) -> Value {
        ask(&self.home, &mut self.owner, request_id, action).await
    }

    async fn create(&mut self, request_id: &str, name: &str) -> String {
        let automation = self.input(name, true);
        let reply = self
            .ask(
                request_id,
                json!({ "type": "createAutomation", "automation": automation }),
            )
            .await;
        reply["automation"]["id"].as_str().unwrap().to_string()
    }

    async fn listed(&mut self, request_id: &str) -> Vec<(String, bool)> {
        let reply = self
            .ask(request_id, json!({ "type": "listAutomations" }))
            .await;
        reply["automations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|automation| {
                (
                    automation["name"].as_str().unwrap().to_string(),
                    automation["enabled"].as_bool().unwrap(),
                )
            })
            .collect()
    }

    async fn got(&mut self, request_id: &str, automation_id: &str) -> Value {
        let sent = self.owner.seal(
            request_id,
            json!({ "type": "getAutomation", "automationId": automation_id }),
        );
        self.home.exchange(&self.owner, &sent).await
    }

    async fn run_ids(&mut self, request_id: &str, automation_id: &str) -> Vec<String> {
        let reply = self
            .ask(
                request_id,
                json!({ "type": "listAutomationRuns", "automationId": automation_id }),
            )
            .await;
        reply["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|run| run["id"].as_str().unwrap().to_string())
            .collect()
    }

    async fn attention(&mut self, request_id: &str) -> Value {
        self.ask(request_id, json!({ "type": "getAutomationAttention" }))
            .await
    }
}

fn kinds(attention: &Value) -> Vec<String> {
    attention["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["kind"].as_str().unwrap().to_string())
        .filter(|kind| kind != "schedulesPaused")
        .collect()
}

fn owned(listed: &[(&str, bool)]) -> Vec<(String, bool)> {
    listed
        .iter()
        .map(|(name, enabled)| ((*name).to_string(), *enabled))
        .collect()
}

async fn edits_are_read_on_the_next_request(mut home: Automations) {
    let hall = home.create("create", "Hall").await;
    assert_eq!(home.listed("warm-list").await, owned(&[("Hall", true)]));
    assert_eq!(
        home.got("warm-get", &hall).await["automation"]["name"],
        "Hall"
    );

    let edited = home.input("Landing", true);
    home.ask(
        "edit",
        json!({ "type": "updateAutomation", "automationId": hall, "automation": edited }),
    )
    .await;
    assert_eq!(
        home.listed("edited-list").await,
        owned(&[("Landing", true)])
    );
    assert_eq!(
        home.got("edited-get", &hall).await["automation"]["name"],
        "Landing"
    );

    home.ask(
        "disable",
        json!({ "type": "setAutomationEnabled", "automationId": hall, "enabled": false }),
    )
    .await;
    assert_eq!(
        home.listed("disabled-list").await,
        owned(&[("Landing", false)])
    );
    assert_eq!(
        home.got("disabled-get", &hall).await["automation"]["enabled"],
        false
    );

    home.ask(
        "enable",
        json!({ "type": "setAutomationEnabled", "automationId": hall, "enabled": true }),
    )
    .await;
    assert_eq!(
        home.listed("enabled-list").await,
        owned(&[("Landing", true)])
    );
    assert_eq!(
        home.got("enabled-get", &hall).await["automation"]["enabled"],
        true
    );
}

async fn creates_and_deletes_are_read_on_the_next_request(mut home: Automations) {
    let hall = home.create("hall", "Hall").await;
    assert_eq!(home.listed("warm-list").await, owned(&[("Hall", true)]));
    assert_eq!(
        home.got("warm-get", &hall).await["automation"]["name"],
        "Hall"
    );

    home.create("porch", "Porch").await;
    assert_eq!(
        home.listed("created").await,
        owned(&[("Hall", true), ("Porch", true)])
    );

    home.ask(
        "delete",
        json!({ "type": "deleteAutomation", "automationId": hall }),
    )
    .await;
    assert_eq!(home.listed("deleted").await, owned(&[("Porch", true)]));
    let gone = home.got("deleted-get", &hall).await;
    assert_eq!(error_code(&gone), "automation_not_found", "{gone}");
}

async fn a_new_run_is_read_on_the_next_request(mut home: Automations) {
    let hall = home.create("create", "Hall").await;
    assert_eq!(home.run_ids("warm-runs", &hall).await, Vec::<String>::new());
    assert_eq!(
        kinds(&home.attention("warm-attention").await),
        Vec::<String>::new()
    );
    let listed = home
        .ask("warm-list", json!({ "type": "listAutomations" }))
        .await;
    assert_eq!(listed["automations"][0]["lastRun"], Value::Null, "{listed}");

    let ran = home
        .ask(
            "run",
            json!({ "type": "runAutomationNow", "automationId": hall }),
        )
        .await;
    let run_id = ran["run"]["id"].as_str().unwrap().to_string();

    assert_eq!(home.run_ids("runs", &hall).await, [run_id.as_str()]);
    let attention = home.attention("attention").await;
    assert_eq!(kinds(&attention), ["runFailed"], "{attention}");
    let failed = attention["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "runFailed")
        .unwrap();
    assert_eq!(failed["runId"], run_id.as_str(), "{attention}");
    let listed = home.ask("list", json!({ "type": "listAutomations" })).await;
    assert_eq!(
        listed["automations"][0]["lastRun"]["id"],
        run_id.as_str(),
        "{listed}"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_edited_automation_is_read_with_its_change() {
    let _home = test_support::HOME_TABLES.lock().await;
    edits_are_read_on_the_next_request(automations(Home::new().await).await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_created_and_a_deleted_automation_are_read_on_the_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    creates_and_deletes_are_read_on_the_next_request(automations(Home::new().await).await).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_new_run_shows_in_the_runs_and_attention_on_the_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    a_new_run_is_read_on_the_next_request(automations(Home::new().await).await).await;
}

impl Automations {
    async fn rename_quietly(&self, name: &str) {
        test_support::execute_sql(
            &self.home.state().home.db,
            format!("UPDATE automations SET name = '{name}'"),
        )
        .await;
    }

    async fn sweep(&self) {
        nemu_home::automations::sweep_runs(&self.home.state().home)
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retention_sweep_that_removes_nothing_keeps_the_cached_automations() {
    let _home = test_support::HOME_TABLES.lock().await;
    let mut home = automations(Home::new().await).await;
    home.create("create", "Hall").await;
    assert_eq!(home.listed("warm").await, owned(&[("Hall", true)]));
    home.rename_quietly("Quiet").await;

    home.sweep().await;

    assert_eq!(
        home.listed("listed").await,
        owned(&[("Hall", true)]),
        "a change Core didn't make isn't seen while the list is cached"
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_retention_sweep_that_removes_a_run_is_read_on_the_next_request() {
    let _home = test_support::HOME_TABLES.lock().await;
    let mut home = automations(Home::new().await).await;
    let hall = home.create("create", "Hall").await;
    home.ask(
        "run",
        json!({ "type": "runAutomationNow", "automationId": hall }),
    )
    .await;
    assert_eq!(home.run_ids("warm-runs", &hall).await.len(), 1);
    test_support::execute_sql(
        &home.home.state().home.db,
        "UPDATE automation_runs SET due_at = now() - interval '400 days'".to_string(),
    )
    .await;

    home.sweep().await;

    assert_eq!(home.run_ids("runs", &hall).await, Vec::<String>::new());
}

async fn down() -> Home {
    Home::configured(|home| home.cache = test_support::down_cache()).await
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn automations_runs_and_attention_work_while_the_cache_is_down() {
    let _home = test_support::HOME_TABLES.lock().await;
    edits_are_read_on_the_next_request(automations(down().await).await).await;
    creates_and_deletes_are_read_on_the_next_request(automations(down().await).await).await;
    a_new_run_is_read_on_the_next_request(automations(down().await).await).await;
}
