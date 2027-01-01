use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures_util::StreamExt;
use nemu_home::controller_network::{
    ControllerConnection, ControllerNetwork, HostNetwork, JoinFuture, NetworkFailure,
    NetworkFuture, TrialState, WifiChangeFailure, WifiCredentials, WifiNetwork, WifiTrial,
};
use tracing::warn;
use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant, connection};

const SERVICE: &str = "org.freedesktop.NetworkManager";
const MANAGER: &str = "org.freedesktop.NetworkManager";
const DEVICE: &str = "org.freedesktop.NetworkManager.Device";
const WIRELESS: &str = "org.freedesktop.NetworkManager.Device.Wireless";
const ACCESS_POINT: &str = "org.freedesktop.NetworkManager.AccessPoint";
const ACTIVE: &str = "org.freedesktop.NetworkManager.Connection.Active";
const CHECKPOINT: &str = "org.freedesktop.NetworkManager.Checkpoint";
const SETTINGS: &str = "org.freedesktop.NetworkManager.Settings";
const PROFILE: &str = "org.freedesktop.NetworkManager.Settings.Connection";
const IP4: &str = "org.freedesktop.NetworkManager.IP4Config";
const IP6: &str = "org.freedesktop.NetworkManager.IP6Config";

const MANAGER_PATH: &str = "/org/freedesktop/NetworkManager";
const SETTINGS_PATH: &str = "/org/freedesktop/NetworkManager/Settings";
const NO_OBJECT: &str = "/";

const TYPE_ETHERNET: u32 = 1;
const TYPE_WIFI: u32 = 2;
const DEVICE_ACTIVATED: u32 = 100;
const DEVICE_FAILED: u32 = 120;
const ACTIVE_ACTIVATED: u32 = 2;
const DELETE_NEW_CONNECTIONS: u32 = 0x02;
const ROLLBACK_OK: u32 = 0;

const VIRTUAL_INTERFACES: &str = "/sys/devices/virtual/net/";
const PROFILE_NAME: &str = "Nemu Controller Wi-Fi";
const NEMU_MARK: &str = "sh.nemu.controller-wifi";

const ANSWERS_WITHIN: Duration = Duration::from_secs(10);
const SCANS_WITHIN: Duration = Duration::from_secs(8);
const SCAN_LOOKS_EVERY: Duration = Duration::from_millis(250);

type Settings = HashMap<String, HashMap<String, OwnedVariant>>;

#[derive(Clone)]
pub struct NetworkManager {
    socket: PathBuf,
}

impl NetworkManager {
    pub fn new(socket: &Path) -> Self {
        Self {
            socket: socket.to_path_buf(),
        }
    }

    async fn bus(&self) -> zbus::Result<Bus> {
        let address = format!("unix:path={}", self.socket.display());
        connection::Builder::address(address.as_str())
            .method_timeout(ANSWERS_WITHIN)
            .build()
            .await
            .map(Bus)
    }
}

impl ControllerNetwork for NetworkManager {
    fn read(&self) -> NetworkFuture<'_, HostNetwork> {
        Box::pin(async {
            let bus = self.bus().await.map_err(unavailable)?;
            bus.host_network().await.map_err(unavailable)
        })
    }

    fn wifi_networks(&self) -> NetworkFuture<'_, Vec<WifiNetwork>> {
        Box::pin(async {
            let bus = self.bus().await.map_err(unavailable)?;
            let radio = bus.radio().await.map_err(unavailable)?;
            bus.scan(&radio).await.map_err(unavailable)?;
            let seen = bus.access_points(&radio).await.map_err(unavailable)?;
            Ok(joinable(&seen))
        })
    }

    fn start_trial(&self, undone_after: Duration) -> NetworkFuture<'_, Arc<dyn WifiTrial>> {
        Box::pin(async move {
            let bus = self.bus().await.map_err(unavailable)?;
            let radio = bus.radio().await.map_err(unavailable)?;
            bus.refuse_while_on_trial().await?;
            let checkpoint = bus
                .manager()
                .await
                .map_err(unavailable)?
                .call(
                    "CheckpointCreate",
                    &(vec![&radio], seconds(undone_after), DELETE_NEW_CONNECTIONS),
                )
                .await
                .map_err(unavailable)?;
            let trial: Arc<dyn WifiTrial> = Arc::new(Trial {
                network_manager: self.clone(),
                radio,
                checkpoint,
                profile: Mutex::default(),
                asked_to_keep: AtomicBool::new(false),
            });
            Ok(trial)
        })
    }

    fn forget_wifi(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let bus = self.bus().await.map_err(unavailable)?;
            bus.refuse_while_on_trial().await?;
            for profile in bus.saved_profiles().await.map_err(unavailable)? {
                bus.delete(&profile.path).await.map_err(unavailable)?;
            }
            Ok(())
        })
    }
}

struct Trial {
    network_manager: NetworkManager,
    radio: OwnedObjectPath,
    checkpoint: OwnedObjectPath,
    profile: Mutex<Option<OwnedObjectPath>>,
    asked_to_keep: AtomicBool,
}

impl WifiTrial for Trial {
    fn join<'a>(&'a self, credentials: &'a WifiCredentials) -> JoinFuture<'a> {
        Box::pin(async move {
            self.activate(credentials).await.unwrap_or_else(|error| {
                warn!(error = name_of(&error), "NetworkManager refused to join");
                Err(WifiChangeFailure::Unknown)
            })
        })
    }

    fn undo_after(&self, left: Duration) -> NetworkFuture<'_, ()> {
        Box::pin(async move {
            let bus = self.network_manager.bus().await.map_err(unavailable)?;
            let adjusted = bus.manager().await.map_err(unavailable)?;
            adjusted
                .call(
                    "CheckpointAdjustRollbackTimeout",
                    &(&self.checkpoint, seconds(left)),
                )
                .await
                .map_err(unavailable)
        })
    }

    fn state(&self) -> NetworkFuture<'_, TrialState> {
        Box::pin(async {
            let bus = self.network_manager.bus().await.map_err(unavailable)?;
            self.look(&bus).await.map_err(unavailable)
        })
    }

    fn is_connected(&self) -> NetworkFuture<'_, bool> {
        Box::pin(async {
            let bus = self.network_manager.bus().await.map_err(unavailable)?;
            self.is_active(&bus).await.map_err(unavailable)
        })
    }

    fn keep(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let bus = self.network_manager.bus().await.map_err(unavailable)?;
            let profile = self.profile().ok_or_else(|| {
                NetworkFailure::Unavailable("nothing was joined on this trial".to_string())
            })?;
            bus.at(&profile, PROFILE)
                .await
                .map_err(unavailable)?
                .call::<_, _, ()>("Save", &())
                .await
                .map_err(unavailable)?;
            self.asked_to_keep.store(true, Ordering::SeqCst);
            bus.manager()
                .await
                .map_err(unavailable)?
                .call::<_, _, ()>("CheckpointDestroy", &(&self.checkpoint,))
                .await
                .map_err(unavailable)?;
            bus.delete_all_but(&profile).await;
            Ok(())
        })
    }

    fn undo(&self) -> NetworkFuture<'_, ()> {
        Box::pin(async {
            let bus = self.network_manager.bus().await.map_err(unavailable)?;
            let results: HashMap<String, u32> = bus
                .manager()
                .await
                .map_err(unavailable)?
                .call("CheckpointRollback", &(&self.checkpoint,))
                .await
                .map_err(unavailable)?;
            for result in results
                .into_values()
                .filter(|result| *result != ROLLBACK_OK)
            {
                warn!(result, "NetworkManager couldn't restore the previous Wi-Fi");
            }
            Ok(())
        })
    }
}

impl Trial {
    fn profile(&self) -> Option<OwnedObjectPath> {
        self.profile
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    async fn activate(
        &self,
        credentials: &WifiCredentials,
    ) -> zbus::Result<Result<(), WifiChangeFailure>> {
        let bus = self.network_manager.bus().await?;
        let mut found = find(&bus.access_points(&self.radio).await?, credentials);
        if found.is_err() {
            bus.scan(&self.radio).await?;
            found = find(&bus.access_points(&self.radio).await?, credentials);
        }
        let security = match found {
            Ok(security) => security,
            Err(failure) => return Ok(Err(failure)),
        };
        let device = bus.at(&self.radio, DEVICE).await?;
        let mut changes = device.receive_signal("StateChanged").await?;
        let (profile, _, _): (
            OwnedObjectPath,
            OwnedObjectPath,
            HashMap<String, OwnedVariant>,
        ) = bus
            .manager()
            .await?
            .call(
                "AddAndActivateConnection2",
                &(
                    new_profile(credentials, security),
                    &self.radio,
                    zbus::ObjectPath::try_from(NO_OBJECT)?,
                    HashMap::from([("persist", Variant::from("memory"))]),
                ),
            )
            .await?;
        *self.profile.lock().unwrap_or_else(PoisonError::into_inner) = Some(profile);
        if self.is_active(&bus).await? {
            return Ok(Ok(()));
        }
        while let Some(change) = changes.next().await {
            let (state, _, reason): (u32, u32, u32) = change.body().deserialize()?;
            match state {
                DEVICE_FAILED => return Ok(Err(failure_of(reason))),
                DEVICE_ACTIVATED if self.is_active(&bus).await? => return Ok(Ok(())),
                _ => {}
            }
        }
        Ok(Err(WifiChangeFailure::Unknown))
    }

    async fn is_active(&self, bus: &Bus) -> zbus::Result<bool> {
        let Some(profile) = self.profile() else {
            return Ok(false);
        };
        let device = bus.at(&self.radio, DEVICE).await?;
        let active: OwnedObjectPath = device.get_property("ActiveConnection").await?;
        if active.as_str() == NO_OBJECT {
            return Ok(false);
        }
        let active = bus.at(&active, ACTIVE).await?;
        Ok(
            active.get_property::<OwnedObjectPath>("Connection").await? == profile
                && active.get_property::<u32>("State").await? == ACTIVE_ACTIVATED,
        )
    }

    async fn look(&self, bus: &Bus) -> zbus::Result<TrialState> {
        if bus.checkpoints().await?.contains(&self.checkpoint) {
            match self.left(bus).await {
                Ok(left) => return Ok(TrialState::Running { left }),
                Err(error) if bus.checkpoints().await?.contains(&self.checkpoint) => {
                    return Err(error);
                }
                Err(_) => {}
            }
        }
        let Some(profile) = self.profile() else {
            return Ok(TrialState::Undone);
        };
        if !bus.profile_paths().await?.contains(&profile) {
            return Ok(TrialState::Undone);
        }
        if self.asked_to_keep.load(Ordering::SeqCst) {
            bus.delete_all_but(&profile).await;
            return Ok(TrialState::Kept);
        }
        bus.delete(&profile).await?;
        Ok(TrialState::Undone)
    }

    async fn left(&self, bus: &Bus) -> zbus::Result<Duration> {
        let checkpoint = bus.at(&self.checkpoint, CHECKPOINT).await?;
        let created: i64 = checkpoint.get_property("Created").await?;
        let timeout: u32 = checkpoint.get_property("RollbackTimeout").await?;
        let ends =
            Duration::from_millis(created.unsigned_abs()) + Duration::from_secs(u64::from(timeout));
        Ok(ends.saturating_sub(since_boot()?))
    }
}

struct Bus(Connection);

struct SavedProfile {
    path: OwnedObjectPath,
    ssid: String,
    last_used: u64,
}

struct AccessPoint {
    ssid: Vec<u8>,
    signal: u8,
    security: Option<Security>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Security {
    Open,
    Wpa2,
    Wpa3,
}

impl Security {
    const PRIVACY: u32 = 0x1;
    const PSK: u32 = 0x100;
    const SAE: u32 = 0x400;
    const OWE_TRANSITION: u32 = 0x1000;

    fn of(flags: u32, wpa: u32, rsn: u32) -> Option<Self> {
        if rsn & Self::PSK != 0 {
            Some(Self::Wpa2)
        } else if rsn & Self::SAE != 0 {
            Some(Self::Wpa3)
        } else if flags & Self::PRIVACY == 0 && wpa == 0 && rsn & !Self::OWE_TRANSITION == 0 {
            Some(Self::Open)
        } else {
            None
        }
    }

    fn key_management(self) -> Option<&'static str> {
        match self {
            Self::Open => None,
            Self::Wpa2 => Some("wpa-psk"),
            Self::Wpa3 => Some("sae"),
        }
    }
}

impl Bus {
    async fn at(&self, path: &OwnedObjectPath, interface: &str) -> zbus::Result<Proxy<'static>> {
        self.proxy(path.as_str(), interface).await
    }

    async fn proxy(&self, path: &str, interface: &str) -> zbus::Result<Proxy<'static>> {
        zbus::proxy::Builder::new(&self.0)
            .destination(SERVICE)
            .path(path.to_string())
            .interface(interface.to_string())
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await
    }

    async fn manager(&self) -> zbus::Result<Proxy<'static>> {
        self.proxy(MANAGER_PATH, MANAGER).await
    }

    async fn checkpoints(&self) -> zbus::Result<Vec<OwnedObjectPath>> {
        self.manager().await?.get_property("Checkpoints").await
    }

    async fn refuse_while_on_trial(&self) -> Result<(), NetworkFailure> {
        match self.checkpoints().await.map_err(unavailable)?.as_slice() {
            [] => Ok(()),
            _ => Err(NetworkFailure::OnTrialAlready),
        }
    }

    async fn devices(&self) -> zbus::Result<Vec<OwnedObjectPath>> {
        self.manager().await?.get_property("Devices").await
    }

    async fn radio(&self) -> zbus::Result<OwnedObjectPath> {
        for path in self.devices().await? {
            let device = self.at(&path, DEVICE).await?;
            if device.get_property::<u32>("DeviceType").await? == TYPE_WIFI {
                return Ok(path);
            }
        }
        Err(zbus::Error::Failure("there is no Wi-Fi radio".to_string()))
    }

    async fn host_network(&self) -> zbus::Result<HostNetwork> {
        let mut connections = Vec::new();
        for path in self.devices().await? {
            match self.connection(&path).await {
                Ok(connection) => connections.extend(connection),
                Err(error) if self.devices().await?.contains(&path) => return Err(error),
                Err(_) => {}
            }
        }
        let saved_wifi = self
            .saved_profiles()
            .await?
            .into_iter()
            .max_by_key(|profile| profile.last_used)
            .map(|profile| profile.ssid);
        Ok(HostNetwork {
            connections,
            saved_wifi,
        })
    }

    async fn connection(
        &self,
        path: &OwnedObjectPath,
    ) -> zbus::Result<Option<ControllerConnection>> {
        let device = self.at(path, DEVICE).await?;
        let kind: u32 = device.get_property("DeviceType").await?;
        let hardware: String = device.get_property("Udi").await?;
        if !matches!(kind, TYPE_ETHERNET | TYPE_WIFI) || hardware.starts_with(VIRTUAL_INTERFACES) {
            return Ok(None);
        }
        let interface: String = device.get_property("Interface").await?;
        let connected = device.get_property::<u32>("State").await? == DEVICE_ACTIVATED;
        let mut addresses = Vec::new();
        if connected {
            for (property, interface) in [("Ip4Config", IP4), ("Ip6Config", IP6)] {
                let config: OwnedObjectPath = device.get_property(property).await?;
                addresses.extend(self.addresses(&config, interface).await?);
            }
        }
        if kind == TYPE_ETHERNET {
            return Ok(Some(ControllerConnection::Ethernet {
                interface,
                connected,
                addresses,
            }));
        }
        let joined = match connected {
            true => self.joined_access_point(path).await?,
            false => None,
        };
        Ok(Some(ControllerConnection::Wifi {
            interface,
            connected,
            addresses,
            ssid: joined
                .as_ref()
                .map(|joined| String::from_utf8_lossy(&joined.ssid).into_owned()),
            signal: joined.map(|joined| joined.signal),
        }))
    }

    async fn addresses(
        &self,
        config: &OwnedObjectPath,
        interface: &str,
    ) -> zbus::Result<Vec<String>> {
        if config.as_str() == NO_OBJECT {
            return Ok(Vec::new());
        }
        let data: Vec<HashMap<String, OwnedVariant>> = self
            .at(config, interface)
            .await?
            .get_property("AddressData")
            .await?;
        Ok(data
            .into_iter()
            .filter_map(|mut address| String::try_from(address.remove("address")?).ok())
            .filter(|address| !is_link_local(address))
            .collect())
    }

    async fn joined_access_point(
        &self,
        radio: &OwnedObjectPath,
    ) -> zbus::Result<Option<AccessPoint>> {
        let wireless = self.at(radio, WIRELESS).await?;
        let joined: OwnedObjectPath = wireless.get_property("ActiveAccessPoint").await?;
        if joined.as_str() == NO_OBJECT {
            return Ok(None);
        }
        Ok(self.access_point(&joined).await.ok())
    }

    async fn access_point(&self, path: &OwnedObjectPath) -> zbus::Result<AccessPoint> {
        let access_point = self.at(path, ACCESS_POINT).await?;
        Ok(AccessPoint {
            ssid: access_point.get_property("Ssid").await?,
            signal: access_point.get_property::<u8>("Strength").await?.min(100),
            security: Security::of(
                access_point.get_property("Flags").await?,
                access_point.get_property("WpaFlags").await?,
                access_point.get_property("RsnFlags").await?,
            ),
        })
    }

    async fn access_points(&self, radio: &OwnedObjectPath) -> zbus::Result<Vec<AccessPoint>> {
        let wireless = self.at(radio, WIRELESS).await?;
        let paths: Vec<OwnedObjectPath> = wireless.call("GetAllAccessPoints", &()).await?;
        let mut seen = Vec::with_capacity(paths.len());
        for path in paths {
            seen.extend(self.access_point(&path).await.ok());
        }
        Ok(seen)
    }

    async fn scan(&self, radio: &OwnedObjectPath) -> zbus::Result<()> {
        let wireless = self.at(radio, WIRELESS).await?;
        let last_scan = || wireless.get_property::<i64>("LastScan");
        let before = last_scan().await?;
        let options = HashMap::<&str, Variant<'_>>::new();
        let asked = wireless
            .call::<_, _, ()>("RequestScan", &(options,))
            .await
            .is_ok();
        let finished = async {
            loop {
                if last_scan().await? != before
                    || (!asked && !self.access_points(radio).await?.is_empty())
                {
                    return Ok(());
                }
                tokio::time::sleep(SCAN_LOOKS_EVERY).await;
            }
        };
        tokio::time::timeout(SCANS_WITHIN, finished)
            .await
            .unwrap_or(Ok(()))
    }

    async fn profile_paths(&self) -> zbus::Result<Vec<OwnedObjectPath>> {
        self.proxy(SETTINGS_PATH, SETTINGS)
            .await?
            .call("ListConnections", &())
            .await
    }

    async fn saved_profiles(&self) -> zbus::Result<Vec<SavedProfile>> {
        let mut saved = Vec::new();
        for path in self.profile_paths().await? {
            match self.saved_profile(&path).await {
                Ok(profile) => saved.extend(profile),
                Err(error) if self.profile_paths().await?.contains(&path) => return Err(error),
                Err(_) => {}
            }
        }
        Ok(saved)
    }

    async fn saved_profile(&self, path: &OwnedObjectPath) -> zbus::Result<Option<SavedProfile>> {
        let profile = self.at(path, PROFILE).await?;
        if profile.get_property("Unsaved").await? {
            return Ok(None);
        }
        let mut settings: Settings = profile.call("GetSettings", &()).await?;
        if !is_nemus(&mut settings) {
            return Ok(None);
        }
        let ssid = take::<Vec<u8>>(&mut settings, "802-11-wireless", "ssid").unwrap_or_default();
        Ok(Some(SavedProfile {
            path: path.clone(),
            ssid: String::from_utf8_lossy(&ssid).into_owned(),
            last_used: take(&mut settings, "connection", "timestamp").unwrap_or_default(),
        }))
    }

    async fn delete(&self, profile: &OwnedObjectPath) -> zbus::Result<()> {
        self.at(profile, PROFILE).await?.call("Delete", &()).await
    }

    async fn delete_all_but(&self, kept: &OwnedObjectPath) {
        let deleted = async {
            for profile in self.saved_profiles().await? {
                if profile.path != *kept {
                    self.delete(&profile.path).await?;
                }
            }
            zbus::Result::Ok(())
        };
        if let Err(error) = deleted.await {
            warn!(%error, "the previous Controller Wi-Fi is still saved");
        }
    }
}

fn take<T: TryFrom<OwnedVariant>>(settings: &mut Settings, group: &str, name: &str) -> Option<T> {
    T::try_from(settings.get_mut(group)?.remove(name)?).ok()
}

fn is_nemus(settings: &mut Settings) -> bool {
    take::<HashMap<String, String>>(settings, "user", "data")
        .is_some_and(|data| data.contains_key(NEMU_MARK))
}

fn new_profile<'a>(
    credentials: &'a WifiCredentials,
    security: Security,
) -> HashMap<&'static str, HashMap<&'static str, Variant<'a>>> {
    let mut profile = HashMap::from([
        (
            "connection",
            HashMap::from([
                ("id", Variant::from(PROFILE_NAME)),
                ("type", Variant::from("802-11-wireless")),
            ]),
        ),
        (
            "802-11-wireless",
            HashMap::from([("ssid", Variant::from(credentials.ssid().as_bytes()))]),
        ),
        (
            "ipv4",
            HashMap::from([
                ("method", Variant::from("auto")),
                ("may-fail", Variant::from(false)),
            ]),
        ),
        ("ipv6", HashMap::from([("method", Variant::from("auto"))])),
        (
            "user",
            HashMap::from([("data", Variant::from(HashMap::from([(NEMU_MARK, "yes")])))]),
        ),
    ]);
    if let (Some(key_management), Some(password)) =
        (security.key_management(), credentials.password())
    {
        profile.insert(
            "802-11-wireless-security",
            HashMap::from([
                ("key-mgmt", Variant::from(key_management)),
                ("psk", Variant::from(password.expose())),
            ]),
        );
    }
    profile
}

fn find(
    seen: &[AccessPoint],
    credentials: &WifiCredentials,
) -> Result<Security, WifiChangeFailure> {
    let strongest = |takes_password: bool| {
        seen.iter()
            .filter(|seen| seen.ssid == credentials.ssid().as_bytes())
            .filter_map(|seen| Some((seen.signal, seen.security?)))
            .filter(|(_, security)| (*security != Security::Open) == takes_password)
            .max_by_key(|(signal, _)| *signal)
            .map(|(_, security)| security)
    };
    let has_password = credentials.password().is_some();
    strongest(has_password).ok_or_else(|| match strongest(true) {
        Some(_) => WifiChangeFailure::WrongPassword,
        None => WifiChangeFailure::NetworkNotFound,
    })
}

fn joinable(seen: &[AccessPoint]) -> Vec<WifiNetwork> {
    let mut strongest = BTreeMap::<&str, WifiNetwork>::new();
    for seen in seen {
        let (Ok(ssid), Some(security)) = (std::str::from_utf8(&seen.ssid), seen.security) else {
            continue;
        };
        if ssid.trim_matches('\0').is_empty() {
            continue;
        }
        if strongest
            .get(ssid)
            .is_none_or(|known| known.signal < seen.signal)
        {
            strongest.insert(
                ssid,
                WifiNetwork {
                    ssid: ssid.to_string(),
                    signal: seen.signal,
                    needs_password: security != Security::Open,
                },
            );
        }
    }
    let mut networks: Vec<_> = strongest.into_values().collect();
    networks.sort_by_key(|network| std::cmp::Reverse(network.signal));
    networks
}

fn failure_of(reason: u32) -> WifiChangeFailure {
    match reason {
        5 | 15..=17 => WifiChangeFailure::NoAddress,
        7 => WifiChangeFailure::WrongPassword,
        53 => WifiChangeFailure::NetworkNotFound,
        _ => WifiChangeFailure::Unknown,
    }
}

fn is_link_local(address: &str) -> bool {
    address
        .parse::<std::net::Ipv6Addr>()
        .is_ok_and(|address| address.is_unicast_link_local())
}

fn seconds(time: Duration) -> u32 {
    u32::try_from(time.as_secs()).unwrap_or(u32::MAX)
}

fn since_boot() -> zbus::Result<Duration> {
    let uptime = std::fs::read_to_string("/proc/uptime")?;
    uptime
        .split_whitespace()
        .next()
        .and_then(|seconds| seconds.parse().ok())
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .ok_or_else(|| zbus::Error::Failure("/proc/uptime can't be read".to_string()))
}

fn unavailable(error: zbus::Error) -> NetworkFailure {
    NetworkFailure::Unavailable(error.to_string())
}

fn name_of(error: &zbus::Error) -> &str {
    match error {
        zbus::Error::MethodError(name, _, _) => name.as_str(),
        _ => "no answer",
    }
}

#[cfg(test)]
mod tests {
    use nemu_home::controller_network::WifiPassword;

    use super::*;

    const CCMP: u32 = 0x88;

    fn seen(ssid: &str, signal: u8, (flags, wpa, rsn): (u32, u32, u32)) -> AccessPoint {
        AccessPoint {
            ssid: ssid.as_bytes().to_vec(),
            signal,
            security: Security::of(flags, wpa, rsn),
        }
    }

    const OPEN: (u32, u32, u32) = (0, 0, 0);
    const WEP: (u32, u32, u32) = (1, 0, 0);
    const WPA1: (u32, u32, u32) = (1, 0x144, 0);
    const WPA2: (u32, u32, u32) = (1, 0, 0x100 | CCMP);
    const WPA2_AND_3: (u32, u32, u32) = (1, 0, 0x500 | CCMP);
    const WPA3: (u32, u32, u32) = (1, 0, 0x400 | CCMP);
    const ENTERPRISE: (u32, u32, u32) = (1, 0, 0x200 | CCMP);
    const ENHANCED_OPEN: (u32, u32, u32) = (1, 0, 0x800 | CCMP);

    fn credentials(ssid: &str, password: Option<&str>) -> WifiCredentials {
        let password: Option<WifiPassword> =
            password.map(|given| serde_json::from_value(given.into()).unwrap());
        WifiCredentials::parse(ssid.to_string(), password).unwrap()
    }

    #[test]
    fn the_list_has_each_joinable_network_once_with_its_strongest_signal_first() {
        let networks = joinable(&[
            seen("Home", 40, WPA2),
            seen("Home", 70, WPA2_AND_3),
            seen("Home", 55, WPA2),
            seen("Café", 80, OPEN),
            seen("New", 30, WPA3),
            seen("", 99, WPA2),
            seen("\0\0\0", 99, WPA2),
            seen("Office", 99, ENTERPRISE),
            seen("Old", 99, WEP),
            seen("Older", 99, WPA1),
            seen("Enhanced", 99, ENHANCED_OPEN),
        ]);

        let rows: Vec<_> = networks
            .iter()
            .map(|network| {
                (
                    network.ssid.as_str(),
                    network.signal,
                    network.needs_password,
                )
            })
            .collect();
        assert_eq!(
            rows,
            [("Café", 80, false), ("Home", 70, true), ("New", 30, true)]
        );
    }

    #[test]
    fn a_password_never_goes_to_an_open_network_of_the_same_name() {
        let around = [seen("Home", 90, OPEN), seen("Home", 20, WPA2)];
        let password = Some("correct-horse");

        assert_eq!(
            find(&around, &credentials("Home", password)),
            Ok(Security::Wpa2)
        );
        assert_eq!(
            find(&around, &credentials("Home", None)),
            Ok(Security::Open)
        );
        assert_eq!(
            find(&around[..1], &credentials("Home", password)),
            Err(WifiChangeFailure::NetworkNotFound)
        );
        assert_eq!(
            find(&around[1..], &credentials("Home", None)),
            Err(WifiChangeFailure::WrongPassword)
        );
        assert_eq!(
            find(&around, &credentials("Elsewhere", password)),
            Err(WifiChangeFailure::NetworkNotFound)
        );
    }

    #[test]
    fn only_a_network_that_speaks_wpa3_alone_is_joined_with_it() {
        let key_management = |kind| {
            let security = find(
                &[seen("Home", 50, kind)],
                &credentials("Home", Some("correct-horse")),
            );
            security.unwrap().key_management()
        };
        assert_eq!(key_management(WPA2), Some("wpa-psk"));
        assert_eq!(key_management(WPA2_AND_3), Some("wpa-psk"));
        assert_eq!(key_management(WPA3), Some("sae"));
    }
}
