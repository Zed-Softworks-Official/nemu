use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::audit::{self, AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::require_owner;
use crate::pairing::members::active_membership;
use crate::state::Home;
use crate::updater_control::check_status;

const UNDONE_UNLESS_JOINED_WITHIN: Duration = Duration::from_secs(90);
const JOINS_WITHIN: Duration = Duration::from_secs(75);
const CONFIRMED_WITHIN: Duration = Duration::from_secs(60);
const LOOKS_EVERY: Duration = Duration::from_secs(1);

const UNAVAILABLE: &str = "controller_network_unavailable";
const CHANGE_RUNNING: &str = "wifi_change_running";

pub type NetworkFuture<'a, T> =
    Pin<Box<dyn Future<Output = std::result::Result<T, NetworkFailure>> + Send + 'a>>;
pub type JoinFuture<'a> =
    Pin<Box<dyn Future<Output = std::result::Result<(), WifiChangeFailure>> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetworkFailure {
    OnTrialAlready,
    Unavailable(String),
}

impl From<NetworkFailure> for Error {
    fn from(failure: NetworkFailure) -> Self {
        match failure {
            NetworkFailure::OnTrialAlready => change_running(),
            NetworkFailure::Unavailable(reason) => {
                tracing::warn!(%reason, "the Controller's network can't be reached");
                Error::service_unavailable(
                    UNAVAILABLE,
                    "The Controller can't reach its network settings. Try again in a minute.",
                )
            }
        }
    }
}

pub trait ControllerNetwork: Send + Sync {
    fn read(&self) -> NetworkFuture<'_, HostNetwork>;
    fn wifi_networks(&self) -> NetworkFuture<'_, Vec<WifiNetwork>>;
    fn start_trial(&self, undone_after: Duration) -> NetworkFuture<'_, Arc<dyn WifiTrial>>;
    fn forget_wifi(&self) -> NetworkFuture<'_, ()>;
}

pub trait WifiTrial: Send + Sync {
    fn join<'a>(&'a self, credentials: &'a WifiCredentials) -> JoinFuture<'a>;
    fn undo_after(&self, left: Duration) -> NetworkFuture<'_, ()>;
    fn state(&self) -> NetworkFuture<'_, TrialState>;
    fn is_connected(&self) -> NetworkFuture<'_, bool>;
    fn keep(&self) -> NetworkFuture<'_, ()>;
    fn undo(&self) -> NetworkFuture<'_, ()>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrialState {
    Running { left: Duration },
    Kept,
    Undone,
}

#[derive(Debug, Default)]
pub struct MissingControllerNetwork;

impl MissingControllerNetwork {
    fn refuse<T>(&self) -> NetworkFuture<'_, T> {
        Box::pin(async {
            Err(NetworkFailure::Unavailable(
                "Core was started without a system bus".to_string(),
            ))
        })
    }
}

impl ControllerNetwork for MissingControllerNetwork {
    fn read(&self) -> NetworkFuture<'_, HostNetwork> {
        self.refuse()
    }

    fn wifi_networks(&self) -> NetworkFuture<'_, Vec<WifiNetwork>> {
        self.refuse()
    }

    fn start_trial(&self, _undone_after: Duration) -> NetworkFuture<'_, Arc<dyn WifiTrial>> {
        self.refuse()
    }

    fn forget_wifi(&self) -> NetworkFuture<'_, ()> {
        self.refuse()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostNetwork {
    pub connections: Vec<ControllerConnection>,
    pub saved_wifi: Option<String>,
}

impl HostNetwork {
    fn stays_connected_without_wifi(&self) -> bool {
        self.connections.iter().any(|connection| {
            matches!(
                connection,
                ControllerConnection::Ethernet { connected: true, addresses, .. }
                    if !addresses.is_empty()
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ControllerConnection {
    Ethernet {
        interface: String,
        connected: bool,
        addresses: Vec<String>,
    },
    Wifi {
        interface: String,
        connected: bool,
        addresses: Vec<String>,
        ssid: Option<String>,
        signal: Option<u8>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiNetwork {
    pub ssid: String,
    pub signal: u8,
    pub needs_password: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub struct WifiPassword(String);

impl WifiPassword {
    pub fn expose(&self) -> &str {
        &self.0
    }

    fn is_valid(&self) -> bool {
        match self.0.len() {
            8..=63 => self.0.bytes().all(|byte| matches!(byte, b' '..=b'~')),
            64 => self.0.bytes().all(|byte| byte.is_ascii_hexdigit()),
            _ => false,
        }
    }
}

impl fmt::Debug for WifiPassword {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("WifiPassword(redacted)")
    }
}

impl<'de> Deserialize<'de> for WifiPassword {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        String::deserialize(deserializer)
            .map(Self)
            .map_err(|_| serde::de::Error::custom("the Wi-Fi password must be text"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WifiCredentials {
    ssid: String,
    password: Option<WifiPassword>,
}

impl WifiCredentials {
    pub fn parse(ssid: String, password: Option<WifiPassword>) -> Result<Self> {
        if !(1..=32).contains(&ssid.len()) {
            return Err(Error::bad_request(
                "invalid_wifi_network",
                "A Wi-Fi network name has 1 to 32 bytes.",
            ));
        }
        if password.as_ref().is_some_and(|given| !given.is_valid()) {
            return Err(Error::bad_request(
                "invalid_wifi_password",
                "A Wi-Fi password has 8 to 63 characters.",
            ));
        }
        Ok(Self { ssid, password })
    }

    pub fn ssid(&self) -> &str {
        &self.ssid
    }

    pub fn password(&self) -> Option<&WifiPassword> {
        self.password.as_ref()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WifiChangeFailure {
    WrongPassword,
    NetworkNotFound,
    NoAddress,
    NotConfirmed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum WifiChangeStep {
    Joining,
    AwaitingConfirmation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum WifiChangeOutcome {
    Joined,
    RolledBack { reason: WifiChangeFailure },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct WifiChangeResult {
    id: Uuid,
    ssid: String,
    #[serde(flatten)]
    outcome: WifiChangeOutcome,
}

#[derive(Clone)]
struct RunningChange {
    id: Uuid,
    ssid: String,
    started_by: Option<String>,
    step: WifiChangeStep,
    trial: Arc<dyn WifiTrial>,
}

#[derive(Default)]
struct Changes {
    running: Option<RunningChange>,
    last: Option<WifiChangeResult>,
}

#[derive(Default)]
pub struct ControllerWifi {
    on_nemu_os: AtomicBool,
    turn: tokio::sync::Mutex<()>,
    changes: Mutex<Changes>,
}

impl ControllerWifi {
    pub(crate) fn refuse_while_changing(&self) -> Result<()> {
        match self.changes().running {
            Some(_) => Err(change_running()),
            None => Ok(()),
        }
    }

    fn changes(&self) -> MutexGuard<'_, Changes> {
        self.changes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn running(&self) -> Option<RunningChange> {
        self.changes().running.clone()
    }
}

fn change_running() -> Error {
    Error::conflict(
        CHANGE_RUNNING,
        "The Controller is changing its Wi-Fi. Try again after it.",
    )
}

#[derive(Debug, Serialize)]
pub struct ControllerNetworkResponse {
    network: NetworkView,
}

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
enum NetworkView {
    NotOnNemuOs {
        available: bool,
    },
    OnNemuOs {
        available: bool,
        connections: Vec<ControllerConnection>,
        saved_wifi: Option<SavedWifi>,
        change: Option<WifiChange>,
        last_change: Option<WifiChangeResult>,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedWifi {
    ssid: String,
    can_forget: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WifiChange {
    id: Uuid,
    ssid: String,
    step: WifiChangeStep,
    seconds_left: u64,
}

#[derive(Debug, Serialize)]
pub struct WifiNetworksResponse {
    networks: Vec<WifiNetwork>,
}

pub async fn read_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<ControllerNetworkResponse> {
    active_membership(auth)?;
    if !on_nemu_os(home).await? {
        return Ok(ControllerNetworkResponse {
            network: NetworkView::NotOnNemuOs { available: false },
        });
    }
    let _turn = home.controller_wifi.turn.lock().await;
    view(home).await
}

pub async fn list_wifi_networks(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<WifiNetworksResponse> {
    require_owner(auth)?;
    require_nemu_os(home).await?;
    Ok(WifiNetworksResponse {
        networks: home.controller_network.wifi_networks().await?,
    })
}

pub async fn join_wifi(
    home: &Home,
    auth: &AuthenticatedClient,
    ssid: String,
    password: Option<WifiPassword>,
) -> Result<ControllerNetworkResponse> {
    require_owner(auth)?;
    require_nemu_os(home).await?;
    let credentials = WifiCredentials::parse(ssid, password)?;
    let _turn = home.controller_wifi.turn.lock().await;
    home.controller_wifi.refuse_while_changing()?;
    if home.health.adding.any() {
        return Err(Error::conflict(
            "commissioning_running",
            "A Device is being added. Try again after it.",
        ));
    }
    let (id, ssid) = (Uuid::new_v4(), credentials.ssid().to_string());
    let asked = json!({ "action": "join", "ssid": ssid, "changeId": id });
    record(
        home,
        auth.user_id(),
        "asked to join the Controller to Wi-Fi",
        asked,
    )
    .await?;
    let trial = home
        .controller_network
        .start_trial(UNDONE_UNLESS_JOINED_WITHIN)
        .await?;
    *home.controller_wifi.changes() = Changes {
        running: Some(RunningChange {
            id,
            ssid,
            started_by: auth.user_id(),
            step: WifiChangeStep::Joining,
            trial: Arc::clone(&trial),
        }),
        last: None,
    };
    tokio::spawn(carry_out(home.clone(), id, trial, credentials));
    view(home).await
}

pub async fn confirm_wifi(
    home: &Home,
    auth: &AuthenticatedClient,
    change_id: &str,
) -> Result<ControllerNetworkResponse> {
    require_owner(auth)?;
    require_nemu_os(home).await?;
    let _turn = home.controller_wifi.turn.lock().await;
    let change = home
        .controller_wifi
        .running()
        .filter(|change| change.id.to_string() == change_id)
        .ok_or_else(no_such_change)?;
    if change.step == WifiChangeStep::Joining {
        return Err(not_joined_yet());
    }
    if seconds_left(home, &change).await?.is_none() {
        return Err(no_such_change());
    }
    if !change.trial.is_connected().await? {
        return Err(not_joined_yet());
    }
    if let Err(failure) = change.trial.keep().await {
        match change.trial.state().await? {
            TrialState::Running { .. } => return Err(failure.into()),
            TrialState::Kept => {}
            TrialState::Undone => {
                roll_back(home, &change, WifiChangeFailure::NotConfirmed).await;
                return Err(no_such_change());
            }
        }
    }
    finish(home, &change, WifiChangeOutcome::Joined, auth.user_id()).await;
    view(home).await
}

pub async fn forget_wifi(
    home: &Home,
    auth: &AuthenticatedClient,
) -> Result<ControllerNetworkResponse> {
    require_owner(auth)?;
    require_nemu_os(home).await?;
    let _turn = home.controller_wifi.turn.lock().await;
    home.controller_wifi.refuse_while_changing()?;
    let host = home.controller_network.read().await?;
    let stays_connected = host.stays_connected_without_wifi();
    let Some(ssid) = host.saved_wifi else {
        return Err(Error::conflict(
            "no_saved_wifi",
            "The Controller has no saved Wi-Fi network.",
        ));
    };
    if !stays_connected {
        return Err(Error::conflict(
            "only_connection",
            "Wi-Fi is the Controller's only connection. Plug in a network cable first.",
        ));
    }
    let asked = json!({ "action": "forget", "ssid": ssid });
    record(
        home,
        auth.user_id(),
        "asked to forget the Controller's Wi-Fi",
        asked,
    )
    .await?;
    home.controller_network.forget_wifi().await?;
    view(home).await
}

async fn on_nemu_os(home: &Home) -> Result<bool> {
    let known = &home.controller_wifi.on_nemu_os;
    if known.load(Ordering::Relaxed) {
        return Ok(true);
    }
    let status = check_status(&home.updater).await.map_err(|error| {
        tracing::warn!(%error, "the Updater can't say whether this Controller runs nemuOS");
        Error::service_unavailable(
            UNAVAILABLE,
            "The Controller can't tell yet whether it runs nemuOS. Try again in a minute.",
        )
    })?;
    let on_nemu_os = status.os.is_some();
    known.store(on_nemu_os, Ordering::Relaxed);
    Ok(on_nemu_os)
}

async fn require_nemu_os(home: &Home) -> Result<()> {
    if on_nemu_os(home).await? {
        return Ok(());
    }
    Err(Error::conflict(
        UNAVAILABLE,
        "Nemu manages the Controller's network only on nemuOS.",
    ))
}

fn no_such_change() -> Error {
    Error::not_found(
        "wifi_change_not_found",
        "This Wi-Fi change has ended. Check the Controller's network.",
    )
}

fn not_joined_yet() -> Error {
    Error::conflict(
        "wifi_change_not_joined",
        "The Controller isn't connected to this Wi-Fi network yet.",
    )
}

async fn view(home: &Home) -> Result<ControllerNetworkResponse> {
    let change = match home.controller_wifi.running() {
        Some(running) => seconds_left(home, &running)
            .await?
            .map(|seconds_left| WifiChange {
                id: running.id,
                ssid: running.ssid,
                step: running.step,
                seconds_left,
            }),
        None => None,
    };
    let host = home.controller_network.read().await?;
    let can_forget = change.is_none() && host.stays_connected_without_wifi();
    Ok(ControllerNetworkResponse {
        network: NetworkView::OnNemuOs {
            available: true,
            connections: host.connections,
            saved_wifi: host.saved_wifi.map(|ssid| SavedWifi { ssid, can_forget }),
            change,
            last_change: home.controller_wifi.changes().last.clone(),
        },
    })
}

async fn seconds_left(home: &Home, change: &RunningChange) -> Result<Option<u64>> {
    match (change.trial.state().await?, change.step) {
        (TrialState::Running { left }, _) => Ok(Some(left.as_secs())),
        (_, WifiChangeStep::Joining) => Ok(Some(0)),
        (TrialState::Kept, _) => {
            let confirmed_by = change.started_by.clone();
            finish(home, change, WifiChangeOutcome::Joined, confirmed_by).await;
            Ok(None)
        }
        (TrialState::Undone, _) => {
            roll_back(home, change, WifiChangeFailure::NotConfirmed).await;
            Ok(None)
        }
    }
}

async fn carry_out(home: Home, id: Uuid, trial: Arc<dyn WifiTrial>, credentials: WifiCredentials) {
    let joined = tokio::time::timeout(JOINS_WITHIN, trial.join(&credentials))
        .await
        .unwrap_or(Err(WifiChangeFailure::Unknown));
    drop(credentials);
    let joined = match joined {
        Ok(()) => await_confirmation(&home, &trial).await,
        failed => failed,
    };
    if let Err(reason) = joined {
        undo(&home, id, &trial, reason).await;
        return;
    }
    loop {
        tokio::time::sleep(LOOKS_EVERY).await;
        let _turn = home.controller_wifi.turn.lock().await;
        let Some(change) = home
            .controller_wifi
            .running()
            .filter(|change| change.id == id)
        else {
            return;
        };
        if let Err(error) = seconds_left(&home, &change).await {
            tracing::warn!(error = %error.message, "the Wi-Fi change on trial can't be read");
        }
    }
}

async fn await_confirmation(
    home: &Home,
    trial: &Arc<dyn WifiTrial>,
) -> std::result::Result<(), WifiChangeFailure> {
    let _turn = home.controller_wifi.turn.lock().await;
    trial
        .undo_after(CONFIRMED_WITHIN)
        .await
        .map_err(|failure| {
            tracing::warn!(
                ?failure,
                "a joined Wi-Fi network can't wait for its confirmation"
            );
            WifiChangeFailure::Unknown
        })?;
    if let Some(change) = &mut home.controller_wifi.changes().running {
        change.step = WifiChangeStep::AwaitingConfirmation;
    }
    Ok(())
}

async fn undo(home: &Home, id: Uuid, trial: &Arc<dyn WifiTrial>, reason: WifiChangeFailure) {
    loop {
        if let Err(failure) = trial.undo().await {
            tracing::warn!(?failure, "a failed Wi-Fi change can't be undone yet");
        }
        if undone(home, id, trial, reason).await {
            return;
        }
        tokio::time::sleep(LOOKS_EVERY).await;
    }
}

async fn undone(
    home: &Home,
    id: Uuid,
    trial: &Arc<dyn WifiTrial>,
    reason: WifiChangeFailure,
) -> bool {
    let _turn = home.controller_wifi.turn.lock().await;
    let Some(change) = home
        .controller_wifi
        .running()
        .filter(|change| change.id == id)
    else {
        return true;
    };
    let undone = trial.state().await == Ok(TrialState::Undone);
    if undone {
        roll_back(home, &change, reason).await;
    }
    undone
}

async fn roll_back(home: &Home, change: &RunningChange, reason: WifiChangeFailure) {
    let outcome = WifiChangeOutcome::RolledBack { reason };
    finish(home, change, outcome, change.started_by.clone()).await;
}

async fn finish(
    home: &Home,
    change: &RunningChange,
    outcome: WifiChangeOutcome,
    actor: Option<String>,
) {
    {
        let mut changes = home.controller_wifi.changes();
        changes.running = None;
        changes.last = Some(WifiChangeResult {
            id: change.id,
            ssid: change.ssid.clone(),
            outcome,
        });
    }
    let (summary, mut detail) = match outcome {
        WifiChangeOutcome::Joined => (
            "confirmed the Controller's Wi-Fi",
            json!({ "action": "confirm" }),
        ),
        WifiChangeOutcome::RolledBack { reason } => (
            "the Controller returned to its previous network",
            json!({ "action": "rollBack", "reason": reason }),
        ),
    };
    detail["ssid"] = json!(change.ssid);
    detail["changeId"] = json!(change.id);
    if let Err(error) = record(home, actor, summary, detail).await {
        tracing::error!(error = %error.message, "the end of a Wi-Fi change is not in the audit log");
    }
}

async fn record(
    home: &Home,
    actor_user_id: Option<String>,
    summary: &str,
    detail: serde_json::Value,
) -> Result<()> {
    audit::record(
        &home.db,
        AuditWrite {
            kind: AuditKind::ControllerWifiChange,
            actor_user_id,
            summary: summary.to_string(),
            detail,
        },
    )
    .await
    .map(drop)
    .map_err(Error::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn password(text: &str) -> Option<WifiPassword> {
        Some(WifiPassword(text.to_string()))
    }

    fn parsed(ssid: &str, given: Option<WifiPassword>) -> std::result::Result<(), String> {
        WifiCredentials::parse(ssid.to_string(), given)
            .map(drop)
            .map_err(|error| error.code)
    }

    #[test]
    fn a_network_name_has_1_to_32_bytes() {
        assert_eq!(parsed("a", None), Ok(()));
        assert_eq!(parsed(&"a".repeat(32), None), Ok(()));
        for ssid in [String::new(), "a".repeat(33), "ü".repeat(17)] {
            assert_eq!(parsed(&ssid, None), Err("invalid_wifi_network".into()));
        }
    }

    #[test]
    fn a_password_is_a_wpa_passphrase_or_a_64_digit_hex_key() {
        for good in ["eight ch", &"~".repeat(63), &"aB09".repeat(16)] {
            assert_eq!(parsed("Home", password(good)), Ok(()), "{good}");
        }
        for bad in [
            "",
            "seven c",
            &"z".repeat(64),
            &"a".repeat(65),
            "tab\tinside",
            "ünicode pass",
        ] {
            let refused = parsed("Home", password(bad));
            assert_eq!(refused, Err("invalid_wifi_password".into()), "{bad}");
        }
    }

    #[test]
    fn a_password_shows_up_neither_in_debug_output_nor_in_a_read_error() {
        let given: WifiPassword = serde_json::from_value(json!("correct-horse")).unwrap();
        let credentials = WifiCredentials::parse("Home".into(), Some(given)).unwrap();
        assert!(!format!("{credentials:?}").contains("correct-horse"));

        let error = serde_json::from_value::<WifiPassword>(json!(8_675_309_123_u64)).unwrap_err();
        assert!(!error.to_string().contains("8675309123"), "{error}");
    }
}
