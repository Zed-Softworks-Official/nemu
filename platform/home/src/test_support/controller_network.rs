use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::watch;

use crate::controller_network::{
    ControllerConnection, ControllerNetwork, HostNetwork, JoinFuture, NetworkFailure,
    NetworkFuture, TrialState, WifiChangeFailure, WifiCredentials, WifiNetwork, WifiTrial,
};

#[derive(Clone)]
pub struct FakeControllerNetwork {
    host: Arc<Mutex<FakeHostNetwork>>,
    joins_held: watch::Sender<bool>,
}

#[derive(Default)]
struct FakeHostNetwork {
    cable_out: bool,
    around: Vec<AccessPoint>,
    saved: Vec<Joined>,
    on_air: Option<Joined>,
    trial: Option<Checkpoint>,
    trials_started: usize,
    calls: usize,
    confirmations_fail: bool,
}

#[derive(Clone)]
struct AccessPoint {
    ssid: String,
    password: Option<String>,
    gives_addresses: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct Joined {
    ssid: String,
    password: Option<String>,
}

struct Checkpoint {
    number: usize,
    left: Duration,
    on_air_before: Option<Joined>,
}

impl Default for FakeControllerNetwork {
    fn default() -> Self {
        Self {
            host: Arc::default(),
            joins_held: watch::Sender::new(false),
        }
    }
}

impl FakeControllerNetwork {
    pub fn add_network(&self, ssid: &str, password: Option<&str>) {
        self.host().around.push(AccessPoint {
            ssid: ssid.to_string(),
            password: password.map(str::to_string),
            gives_addresses: true,
        });
    }

    pub fn stop_giving_addresses(&self) {
        for access_point in &mut self.host().around {
            access_point.gives_addresses = false;
        }
    }

    pub fn change_password(&self, ssid: &str, password: &str) {
        let mut host = self.host();
        for access_point in &mut host.around {
            if access_point.ssid == ssid {
                access_point.password = Some(password.to_string());
            }
        }
    }

    pub fn plug_cable(&self, plugged: bool) {
        self.host().cable_out = !plugged;
    }

    pub fn leave_network(&self) {
        self.host().on_air = None;
    }

    pub fn hold_joins(&self, held: bool) {
        self.joins_held.send_replace(held);
    }

    pub fn fail_confirmations(&self, fail: bool) {
        self.host().confirmations_fail = fail;
    }

    pub fn start_trial_without_core(&self) {
        self.host().begin(Duration::from_secs(90));
    }

    pub fn advance(&self, by: Duration) {
        let mut host = self.host();
        if let Some(trial) = &mut host.trial {
            trial.left = trial.left.saturating_sub(by);
            if trial.left.is_zero() {
                host.undo();
            }
        }
    }

    pub fn on_air(&self) -> Option<(String, Option<String>)> {
        let joined = self.host().on_air.clone()?;
        Some((joined.ssid, joined.password))
    }

    pub fn saved(&self) -> Vec<(String, Option<String>)> {
        let saved = self.host().saved.clone();
        saved
            .into_iter()
            .map(|joined| (joined.ssid, joined.password))
            .collect()
    }

    pub fn calls(&self) -> usize {
        self.host().calls
    }

    fn host(&self) -> MutexGuard<'_, FakeHostNetwork> {
        self.host.lock().unwrap()
    }

    fn called(&self) -> MutexGuard<'_, FakeHostNetwork> {
        let mut host = self.host();
        host.calls += 1;
        host
    }
}

impl FakeHostNetwork {
    fn begin(&mut self, left: Duration) -> usize {
        self.trials_started += 1;
        self.trial = Some(Checkpoint {
            number: self.trials_started,
            left,
            on_air_before: self.on_air.clone(),
        });
        self.trials_started
    }

    fn undo(&mut self) {
        if let Some(trial) = self.trial.take() {
            self.on_air = trial.on_air_before;
        }
    }
}

impl ControllerNetwork for FakeControllerNetwork {
    fn read(&self) -> NetworkFuture<'_, HostNetwork> {
        Box::pin(async {
            let host = self.called();
            let cable_in = !host.cable_out;
            let on_air = host.on_air.as_ref();
            let addresses = |connected: bool, address: &str| match connected {
                true => vec![address.to_string()],
                false => Vec::new(),
            };
            Ok(HostNetwork {
                connections: vec![
                    ControllerConnection::Ethernet {
                        interface: "eth0".to_string(),
                        connected: cable_in,
                        addresses: addresses(cable_in, "192.168.1.20"),
                    },
                    ControllerConnection::Wifi {
                        interface: "wlan0".to_string(),
                        connected: on_air.is_some(),
                        addresses: addresses(on_air.is_some(), "192.168.1.21"),
                        ssid: on_air.map(|joined| joined.ssid.clone()),
                        signal: on_air.map(|_| 70),
                    },
                ],
                saved_wifi: host.saved.last().map(|joined| joined.ssid.clone()),
            })
        })
    }

    fn wifi_networks(&self) -> NetworkFuture<'_, Vec<WifiNetwork>> {
        Box::pin(async {
            let host = self.called();
            Ok(host
                .around
                .iter()
                .map(|access_point| WifiNetwork {
                    ssid: access_point.ssid.clone(),
                    signal: 70,
                    needs_password: access_point.password.is_some(),
                })
                .collect())
        })
    }

    fn start_trial(&self, undone_after: Duration) -> NetworkFuture<'_, Arc<dyn WifiTrial>> {
        Box::pin(async move {
            let mut host = self.called();
            if host.trial.is_some() {
                return Err(NetworkFailure::OnTrialAlready);
            }
            let trial: Arc<dyn WifiTrial> = Arc::new(FakeTrial {
                network: self.clone(),
                number: host.begin(undone_after),
                joined: Mutex::default(),
                kept: Mutex::default(),
            });
            Ok(trial)
        })
    }

    fn forget_wifi(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let mut host = self.called();
            if host.trial.is_some() {
                return Err(NetworkFailure::OnTrialAlready);
            }
            host.saved.clear();
            host.on_air = None;
            Ok(())
        })
    }
}

struct FakeTrial {
    network: FakeControllerNetwork,
    number: usize,
    joined: Mutex<Option<Joined>>,
    kept: Mutex<bool>,
}

impl FakeTrial {
    fn is_running(&self, host: &FakeHostNetwork) -> bool {
        host.trial
            .as_ref()
            .is_some_and(|trial| trial.number == self.number)
    }
}

fn gone<T>() -> Result<T, NetworkFailure> {
    Err(NetworkFailure::Unavailable(
        "no such checkpoint".to_string(),
    ))
}

impl WifiTrial for FakeTrial {
    fn join<'a>(&'a self, credentials: &'a WifiCredentials) -> JoinFuture<'a> {
        Box::pin(async move {
            let mut held = self.network.joins_held.subscribe();
            let _ = held.wait_for(|held| !held).await;
            let mut host = self.network.called();
            let given = Joined {
                ssid: credentials.ssid().to_string(),
                password: credentials
                    .password()
                    .map(|password| password.expose().to_string()),
            };
            let access_point = host
                .around
                .iter()
                .find(|access_point| access_point.ssid == given.ssid)
                .cloned()
                .ok_or(WifiChangeFailure::NetworkNotFound)?;
            host.on_air = None;
            if access_point.password != given.password {
                return Err(WifiChangeFailure::WrongPassword);
            }
            if !access_point.gives_addresses {
                return Err(WifiChangeFailure::NoAddress);
            }
            host.on_air = Some(given.clone());
            *self.joined.lock().unwrap() = Some(given);
            Ok(())
        })
    }

    fn undo_after(&self, left: Duration) -> NetworkFuture<'_, ()> {
        Box::pin(async move {
            let mut host = self.network.called();
            if !self.is_running(&host) {
                return gone();
            }
            if let Some(trial) = &mut host.trial {
                trial.left = left;
            }
            Ok(())
        })
    }

    fn state(&self) -> NetworkFuture<'_, TrialState> {
        Box::pin(async {
            let host = self.network.called();
            Ok(match &host.trial {
                Some(trial) if trial.number == self.number => {
                    TrialState::Running { left: trial.left }
                }
                _ if *self.kept.lock().unwrap() => TrialState::Kept,
                _ => TrialState::Undone,
            })
        })
    }

    fn is_connected(&self) -> NetworkFuture<'_, bool> {
        Box::pin(async {
            let host = self.network.called();
            Ok(host.on_air.is_some() && host.on_air == *self.joined.lock().unwrap())
        })
    }

    fn keep(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let mut host = self.network.called();
            if host.confirmations_fail || !self.is_running(&host) {
                return gone();
            }
            host.trial = None;
            host.saved = self.joined.lock().unwrap().clone().into_iter().collect();
            *self.kept.lock().unwrap() = true;
            Ok(())
        })
    }

    fn undo(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let mut host = self.network.called();
            if !self.is_running(&host) {
                return gone();
            }
            host.undo();
            Ok(())
        })
    }
}
