use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nemu_home::commissioning_progress::{CommissioningProgress, CommissioningStep};
use nemu_home::os_update::OsStatus;
use nemu_home::test_support::{FakeControllerNetwork, execute_sql};
use nemu_home::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UPDATER_UNAVAILABLE, UpdaterControl, UpdaterLinkAnswer,
};
use nemu_relay::handler::RequestPath;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::fixture::{Client, body_of, code};
use super::system_status_tests::{Household, household};

const PASSWORD: &str = "correct-horse-battery";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Host {
    NemuOs,
    OtherOs,
    UpdaterDown,
}

struct HostUpdater {
    host: Mutex<Host>,
    asked: AtomicUsize,
}

impl UpdaterControl for HostUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let host = *self.host.lock().unwrap();
        if host == Host::UpdaterDown {
            return Err(UPDATER_UNAVAILABLE.into());
        }
        let os: OsStatus = serde_json::from_value(json!({
            "osVersion": "0.3.0",
            "board": "pi5",
            "osRelease": { "result": "noneToInstall" },
            "updateWindow": { "start": "03:00", "end": "05:00", "timezone": "UTC" },
        }))
        .unwrap();
        Ok(ReleaseStatus {
            platform_version: "0.4.10".into(),
            channel: "stable".into(),
            newer_release_available: false,
            available_release: None,
            maintenance_mode: false,
            rollback_snapshot_available: false,
            rollback_stuck: false,
            update: None,
            last_update_result: None,
            os: (host == Host::NemuOs).then_some(os),
            canary_convex_site_url: None,
        })
    }
    fn install(&self, _: Option<&str>) -> Result<(), String> {
        Err("not under test".into())
    }
    fn rollback(&self) -> Result<(), String> {
        Err("not under test".into())
    }
    fn switch_channel(&self, _: &str) -> Result<SwitchChannelOutcome, String> {
        Err("not under test".into())
    }
    fn maintenance_mode(&self) -> bool {
        false
    }
    fn open_link(&self, _: &str, _: &str) -> Result<UpdaterLinkAnswer, String> {
        Err("not under test".into())
    }
}

struct Controller {
    household: Household,
    network: FakeControllerNetwork,
    updater: Arc<HostUpdater>,
}

async fn controller() -> Controller {
    let network = FakeControllerNetwork::default();
    network.add_network("Home", Some(PASSWORD));
    network.add_network("Guests", None);
    let updater = Arc::new(HostUpdater {
        host: Mutex::new(Host::NemuOs),
        asked: AtomicUsize::default(),
    });
    let mut household = household().await;
    household.home.state.controller_network = Arc::new(network.clone());
    household.home.state.updater = updater.clone();
    household.home = household.home.rebuilt();
    execute_sql(
        &household.home.state.db,
        "DELETE FROM audit_records WHERE kind = 'controller_wifi_change'".into(),
    )
    .await;
    Controller {
        household,
        network,
        updater,
    }
}

fn join(ssid: &str, password: Option<&str>) -> Value {
    match password {
        Some(password) => {
            json!({ "type": "joinControllerWifi", "ssid": ssid, "password": password })
        }
        None => json!({ "type": "joinControllerWifi", "ssid": ssid }),
    }
}

fn confirm(id: &Value) -> Value {
    json!({ "type": "confirmControllerWifi", "changeId": id })
}

fn network_of(reply: Value) -> Value {
    body_of(reply, "controllerNetwork")["network"].take()
}

fn forget() -> Value {
    json!({ "type": "forgetControllerWifi" })
}

fn list() -> Value {
    json!({ "type": "listControllerWifiNetworks" })
}

fn read() -> Value {
    json!({ "type": "getControllerNetwork" })
}

impl Controller {
    fn on(&self, host: Host) {
        *self.updater.host.lock().unwrap() = host;
    }

    fn owner(&self) -> &Client {
        &self.household.owner
    }

    async fn ask(&self, action: Value) -> Value {
        self.household.home.ask(self.owner(), action).await
    }

    async fn network(&self) -> Value {
        network_of(self.ask(read()).await)
    }

    async fn until(&self, what: &str, reached: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..250 {
            let network = self.network().await;
            if reached(&network) {
                return network;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never {what}: {}", self.network().await);
    }

    async fn join_until_awaiting(&self, ssid: &str, password: Option<&str>) -> Value {
        network_of(self.ask(join(ssid, password)).await);
        let network = self
            .until("awaiting confirmation", |network| {
                network["change"]["step"] == "awaitingConfirmation"
            })
            .await;
        network["change"]["id"].clone()
    }

    async fn join_and_confirm(&self, ssid: &str, password: Option<&str>) -> Value {
        let id = self.join_until_awaiting(ssid, password).await;
        network_of(self.ask(confirm(&id)).await)
    }

    async fn ended(&self) -> Value {
        self.until("ended", |network| {
            network["change"].is_null() && !network["lastChange"].is_null()
        })
        .await
    }

    async fn audited(&self) -> Vec<(Value, Value)> {
        let mut records = self.household.home.audit_records().await;
        records.retain(|record| record["kind"] == "controller_wifi_change");
        records
            .into_iter()
            .rev()
            .map(|record| (record["actorUserId"].clone(), record["detail"].clone()))
            .collect()
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn every_member_reads_the_network_on_a_local_link_and_over_the_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.join_and_confirm("Home", Some(PASSWORD)).await;

    let expected = json!({
        "available": true,
        "connections": [
            {
                "kind": "ethernet",
                "interface": "eth0",
                "connected": true,
                "addresses": ["192.168.1.20"],
            },
            {
                "kind": "wifi",
                "interface": "wlan0",
                "connected": true,
                "addresses": ["192.168.1.21"],
                "ssid": "Home",
                "signal": 70,
            },
        ],
        "savedWifi": { "ssid": "Home", "canForget": true },
        "change": null,
    });
    let home = &controller.household.home;
    for client in [&controller.household.owner, &controller.household.member] {
        for path in [home.link(), RequestPath::RELAY] {
            let mut network = network_of(home.ask_on(path, client, read()).await);
            let last = network.as_object_mut().unwrap().remove("lastChange");
            assert_eq!(last.unwrap()["outcome"], "joined");
            assert_eq!(network, expected);
        }
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_lists_the_networks_around_the_controller() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;

    let networks = body_of(controller.ask(list()).await, "controllerWifiNetworks");

    assert_eq!(
        networks,
        json!({ "networks": [
            { "ssid": "Home", "signal": 70, "needsPassword": true },
            { "ssid": "Guests", "signal": 70, "needsPassword": false },
        ] })
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_join_is_kept_once_the_owner_confirms_it() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.network.hold_joins(true);

    let asked = network_of(controller.ask(join("Home", Some(PASSWORD))).await);

    assert_eq!(asked["change"]["ssid"], "Home");
    assert_eq!(asked["change"]["step"], "joining");
    assert_eq!(asked["change"]["secondsLeft"], 90);
    let id = asked["change"]["id"].clone();
    let early = controller.ask(confirm(&id)).await;
    assert_eq!(code(&early), "wifi_change_not_joined", "{early}");

    controller.network.hold_joins(false);
    let joined = controller
        .until("awaiting confirmation", |network| {
            network["change"]["step"] == "awaitingConfirmation"
        })
        .await;
    assert_eq!(joined["change"]["secondsLeft"], 60);
    assert_eq!(joined["savedWifi"], Value::Null);
    assert!(controller.network.saved().is_empty());
    controller.network.advance(Duration::from_secs(20));
    assert_eq!(controller.network().await["change"]["secondsLeft"], 40);

    let confirmed = network_of(controller.ask(confirm(&id)).await);

    assert_eq!(confirmed["change"], Value::Null);
    assert_eq!(
        confirmed["lastChange"],
        json!({ "id": id, "ssid": "Home", "outcome": "joined" })
    );
    assert_eq!(
        confirmed["savedWifi"],
        json!({ "ssid": "Home", "canForget": true })
    );
    let again = controller.ask(confirm(&id)).await;
    assert_eq!(code(&again), "wifi_change_not_found", "{again}");
    assert_eq!(
        controller.audited().await,
        [
            (
                json!("owner-1"),
                json!({ "action": "join", "ssid": "Home", "changeId": id })
            ),
            (
                json!("owner-1"),
                json!({ "action": "confirm", "ssid": "Home", "changeId": id })
            ),
        ]
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_join_nobody_confirms_is_undone_and_the_earlier_wifi_is_back() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.join_and_confirm("Guests", None).await;
    let id = controller.join_until_awaiting("Home", Some(PASSWORD)).await;
    let before = controller.audited().await.len();

    controller.network.advance(Duration::from_secs(60));

    let guests = ("Guests".to_string(), None);
    assert_eq!(controller.network.on_air(), Some(guests.clone()));
    let mut audited = controller.audited().await;
    for _ in 0..250 {
        if audited.len() > before {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        audited = controller.audited().await;
    }
    assert_eq!(
        audited[before..],
        [(
            json!("owner-1"),
            json!({
                "action": "rollBack",
                "reason": "notConfirmed",
                "ssid": "Home",
                "changeId": id,
            })
        )]
    );
    let network = controller.network().await;
    assert_eq!(network["change"], Value::Null);
    assert_eq!(
        network["lastChange"],
        json!({ "id": id, "ssid": "Home", "outcome": "rolledBack", "reason": "notConfirmed" })
    );
    assert_eq!(network["savedWifi"]["ssid"], "Guests");
    assert_eq!(controller.network.saved(), [guests]);
    let late = controller.ask(confirm(&id)).await;
    assert_eq!(code(&late), "wifi_change_not_found", "{late}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_join_that_fails_is_undone_at_once_with_its_reason() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.join_and_confirm("Guests", None).await;
    let guests = Some(("Guests".to_string(), None));

    for (ssid, password, reason) in [
        ("Home", Some("wrong-horse"), "wrongPassword"),
        ("Home", None, "wrongPassword"),
        ("Elsewhere", Some(PASSWORD), "networkNotFound"),
    ] {
        let asked = network_of(controller.ask(join(ssid, password)).await);
        assert_eq!(asked["lastChange"], Value::Null);
        let ended = controller.ended().await;
        assert_eq!(
            ended["lastChange"],
            json!({
                "id": asked["change"]["id"],
                "ssid": ssid,
                "outcome": "rolledBack",
                "reason": reason,
            })
        );
        assert_eq!(controller.network.on_air(), guests, "{reason}");
    }

    controller.network.stop_giving_addresses();
    controller.ask(join("Home", Some(PASSWORD))).await;
    assert_eq!(
        controller.ended().await["lastChange"]["reason"],
        "noAddress"
    );
    let (actor, detail) = controller.audited().await.pop().unwrap();
    assert_eq!(actor, "owner-1");
    assert_eq!(detail["action"], "rollBack");
    assert_eq!(detail["reason"], "noAddress");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_confirmed_join_replaces_the_saved_wifi_also_under_the_same_name() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.join_and_confirm("Guests", None).await;
    controller.join_and_confirm("Home", Some(PASSWORD)).await;
    let home = |password: &str| [("Home".to_string(), Some(password.to_string()))];
    assert_eq!(controller.network.saved(), home(PASSWORD));

    controller.network.change_password("Home", "another-horse");
    controller
        .join_and_confirm("Home", Some("another-horse"))
        .await;

    assert_eq!(controller.network.saved(), home("another-horse"));
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn only_a_checkpoint_networkmanager_gave_up_counts_as_joined() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let id = controller.join_until_awaiting("Home", Some(PASSWORD)).await;

    controller.network.fail_confirmations(true);
    let failed = controller.ask(confirm(&id)).await;
    assert_eq!(code(&failed), "controller_network_unavailable", "{failed}");
    assert_eq!(
        controller.network().await["change"]["step"],
        "awaitingConfirmation"
    );

    controller.network.fail_confirmations(false);
    controller.network.leave_network();
    let off_air = controller.ask(confirm(&id)).await;
    assert_eq!(code(&off_air), "wifi_change_not_joined", "{off_air}");

    controller.network.advance(Duration::from_secs(60));
    assert_eq!(
        controller.ended().await["lastChange"]["reason"],
        "notConfirmed"
    );
    assert!(controller.network.saved().is_empty());
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn one_change_runs_at_a_time() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.join_until_awaiting("Home", Some(PASSWORD)).await;

    for action in [join("Guests", None), forget()] {
        let refused = controller.ask(action).await;
        assert_eq!(code(&refused), "wifi_change_running", "{refused}");
    }
    let commission = json!({ "type": "commissionMatter", "code": "MT:Y.K9042C00KA0648G00" });
    let refused = controller.ask(commission.clone()).await;
    assert_eq!(code(&refused), "wifi_change_running", "{refused}");

    controller.network.advance(Duration::from_secs(60));
    controller.ended().await;
    let allowed = controller.ask(commission).await;
    assert_ne!(code(&allowed), "wifi_change_running", "{allowed}");

    controller.network.start_trial_without_core();
    let refused = controller.ask(join("Guests", None)).await;
    assert_eq!(code(&refused), "wifi_change_running", "{refused}");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_forgets_the_saved_wifi_unless_it_is_the_only_connection() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let nothing = controller.ask(forget()).await;
    assert_eq!(code(&nothing), "no_saved_wifi", "{nothing}");
    controller.join_and_confirm("Home", Some(PASSWORD)).await;

    controller.network.plug_cable(false);
    assert_eq!(controller.network().await["savedWifi"]["canForget"], false);
    let refused = controller.ask(forget()).await;
    assert_eq!(code(&refused), "only_connection", "{refused}");
    assert_eq!(controller.network.saved().len(), 1);

    controller.network.plug_cable(true);
    let forgotten = network_of(controller.ask(forget()).await);

    assert_eq!(forgotten["savedWifi"], Value::Null);
    assert!(controller.network.saved().is_empty());
    assert_eq!(
        controller.audited().await.pop().unwrap(),
        (
            json!("owner-1"),
            json!({ "action": "forget", "ssid": "Home" })
        )
    );
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_member_changes_nothing() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let id = controller.join_until_awaiting("Home", Some(PASSWORD)).await;
    let audited = controller.audited().await;

    for action in [list(), join("Guests", None), confirm(&id), forget()] {
        let refused = controller
            .household
            .home
            .ask(&controller.household.member, action)
            .await;
        assert_eq!(code(&refused), "owner_required", "{refused}");
    }
    assert_eq!(
        controller.network().await["change"]["step"],
        "awaitingConfirmation"
    );
    assert_eq!(controller.audited().await, audited);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_owner_changes_nothing_over_the_relay() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;

    for action in [
        list(),
        join("Home", Some(PASSWORD)),
        confirm(&json!("any")),
        forget(),
    ] {
        let refused = controller
            .household
            .home
            .ask_over_relay(controller.owner(), action)
            .await;
        assert_eq!(code(&refused), "unsupported_action", "{refused}");
    }
    assert_eq!(controller.network.calls(), 0);
    assert_eq!(controller.audited().await, []);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn off_nemu_os_the_network_is_not_available_and_never_touched() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.on(Host::OtherOs);

    assert_eq!(controller.network().await, json!({ "available": false }));
    for action in [
        list(),
        join("Home", Some(PASSWORD)),
        confirm(&json!("any")),
        forget(),
    ] {
        let refused = controller.ask(action).await;
        assert_eq!(
            code(&refused),
            "controller_network_unavailable",
            "{refused}"
        );
    }
    assert_eq!(controller.network.calls(), 0);
    assert_eq!(controller.audited().await, []);
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn an_updater_that_is_down_says_nothing_about_the_os() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    controller.on(Host::UpdaterDown);
    let unknown = controller.ask(read()).await;
    assert_eq!(
        code(&unknown),
        "controller_network_unavailable",
        "{unknown}"
    );
    assert_eq!(controller.network.calls(), 0);

    controller.on(Host::NemuOs);
    let id = controller.join_until_awaiting("Home", Some(PASSWORD)).await;
    controller.on(Host::UpdaterDown);

    let confirmed = network_of(controller.ask(confirm(&id)).await);
    assert_eq!(confirmed["lastChange"]["outcome"], "joined");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn no_join_starts_while_a_device_is_being_added() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let adding = &controller.household.home.state.health.adding;
    adding.matter_progress(&CommissioningProgress::Active {
        step: CommissioningStep::Connecting,
    });

    let refused = controller.ask(join("Home", Some(PASSWORD))).await;
    assert_eq!(code(&refused), "commissioning_running", "{refused}");
    assert_eq!(controller.network.calls(), 0);

    adding.matter_progress(&CommissioningProgress::Completed {});
    controller.join_until_awaiting("Home", Some(PASSWORD)).await;
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn a_malformed_network_or_password_starts_nothing() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let long = "x".repeat(33);
    for (ssid, password, refusal) in [
        (long.as_str(), Some(PASSWORD), "invalid_wifi_network"),
        ("", Some(PASSWORD), "invalid_wifi_network"),
        ("Home", Some("short"), "invalid_wifi_password"),
        ("Home", Some(""), "invalid_wifi_password"),
    ] {
        let refused = controller.ask(join(ssid, password)).await;
        assert_eq!(code(&refused), refusal, "{refused}");
    }
    assert_eq!(controller.network.calls(), 0);
}

#[derive(Clone, Default)]
struct CapturedLog(Arc<Mutex<Vec<u8>>>);

impl Write for CapturedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL database created by the verification script"]
async fn the_password_is_in_no_log_no_reply_and_no_table() {
    let _home = nemu_db::HOME_TABLES.lock().await;
    let controller = controller().await;
    let log = CapturedLog::default();
    let writer = log.clone();
    let _capturing = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    const WRONG: &str = "wrong-horse-battery";
    const DIGITS: u64 = 11_111_111_111;
    let as_number = json!({ "type": "joinControllerWifi", "ssid": "Home", "password": DIGITS });
    let mut replies = vec![controller.ask(as_number).await];
    let sent = join("Home", Some(WRONG));
    replies.push(controller.ask(sent.clone()).await);
    replies.push(controller.ended().await);
    controller.network.fail_confirmations(true);
    let id = controller.join_until_awaiting("Home", Some(PASSWORD)).await;
    replies.push(controller.ask(confirm(&id)).await);
    controller.network.fail_confirmations(false);
    replies.push(controller.ask(confirm(&id)).await);
    replies.push(controller.ask(forget()).await);

    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(
        log.contains("the Controller's network can't be reached"),
        "{log}"
    );
    for secret in [WRONG, PASSWORD, "11111111111"] {
        assert!(!log.contains(secret), "{log}");
        for reply in &replies {
            assert!(!reply.to_string().contains(secret), "{reply}");
        }
        execute_sql(&controller.household.home.state.db, no_table_holds(secret)).await;
    }
    let hash = hex::encode(Sha256::digest(sent.to_string()));
    execute_sql(&controller.household.home.state.db, no_table_holds(&hash)).await;
}

fn no_table_holds(secret: &str) -> String {
    format!(
        "DO $$ DECLARE name regclass; found boolean; BEGIN
           FOR name IN SELECT oid FROM pg_class
             WHERE relkind IN ('r', 'p') AND relnamespace = 'public'::regnamespace
           LOOP
             EXECUTE format('SELECT EXISTS (SELECT FROM %s row WHERE row::text LIKE %L)',
               name, '%{secret}%') INTO found;
             IF found THEN RAISE EXCEPTION 'table % holds the secret', name; END IF;
           END LOOP;
         END $$"
    )
}
