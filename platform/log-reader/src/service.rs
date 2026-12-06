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
    Archiver,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    Compose(&'static str),
    Journald(&'static str),
}

impl Service {
    pub const ALL: [Service; 8] = [
        Service::Core,
        Service::Postgresql,
        Service::MqttBroker,
        Service::Zigbee,
        Service::Matter,
        Service::Updater,
        Service::LogReader,
        Service::Archiver,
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
            Service::Archiver => Origin::Journald("nemu-archiver.service"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Origin, Service};

    #[test]
    fn reads_the_archiver_from_its_journal() {
        assert_eq!(
            Service::Archiver.origin(),
            Origin::Journald("nemu-archiver.service")
        );
    }

    /// Core's `LoggedService` and the protocol's `loggedServiceSchema` read
    /// the same file.
    #[test]
    fn names_the_services_core_and_the_protocol_name() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/service-log/logged-services.json"
        );
        let text = std::fs::read_to_string(path).expect("logged services are checked in");
        let names: Vec<serde_json::Value> =
            serde_json::from_str(&text).expect("a JSON list of names");

        let ours: Vec<serde_json::Value> = Service::ALL
            .iter()
            .map(|service| serde_json::to_value(service).expect("a name"))
            .collect();
        assert_eq!(ours, names);
    }
}
