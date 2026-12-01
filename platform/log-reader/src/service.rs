use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    Core,
    Postgresql,
    MqttBroker,
    Zigbee,
    Matter,
    Updater,
    LogReader,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    Compose(&'static str),
    Journald(&'static str),
}

impl Service {
    pub const ALL: [Service; 7] = [
        Service::Core,
        Service::Postgresql,
        Service::MqttBroker,
        Service::Zigbee,
        Service::Matter,
        Service::Updater,
        Service::LogReader,
    ];

    pub fn origin(self) -> Origin {
        match self {
            Service::Core => Origin::Compose("nemu-core"),
            Service::Postgresql => Origin::Compose("postgres"),
            Service::MqttBroker => Origin::Compose("mosquitto"),
            Service::Zigbee => Origin::Compose("zigbee2mqtt"),
            Service::Matter => Origin::Compose("nemu-matter"),
            Service::Updater => Origin::Journald("nemu-updater.service"),
            Service::LogReader => Origin::Journald("nemu-logs.service"),
        }
    }
}
