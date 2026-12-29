use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    Core,
    Postgresql,
    MqttBroker,
    Valkey,
    Zigbee,
    Matter,
    Updater,
    LogReader,
    Archiver,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unit {
    Compose(&'static str),
    Systemd(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    CoreHealth,
    CoreFlag(&'static str),
    ContainerHealth(&'static str),
    Mqtt,
    Valkey,
    Socket {
        path: &'static str,
        request: &'static str,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Row {
    pub unit: Unit,
    pub probe: Probe,
    pub manual: bool,
    pub depends_on: &'static [Service],
}

impl Service {
    pub const ALL: [Self; 9] = [
        Self::Core,
        Self::Postgresql,
        Self::MqttBroker,
        Self::Valkey,
        Self::Zigbee,
        Self::Matter,
        Self::Updater,
        Self::LogReader,
        Self::Archiver,
    ];

    pub const fn row(self) -> Row {
        match self {
            Self::Core => Row {
                unit: Unit::Compose("nemu-core"),
                probe: Probe::CoreHealth,
                manual: false,
                depends_on: &[Self::Postgresql],
            },
            Self::Postgresql => Row {
                unit: Unit::Compose("postgres"),
                probe: Probe::ContainerHealth("postgres"),
                manual: false,
                depends_on: &[],
            },
            Self::MqttBroker => Row {
                unit: Unit::Compose("mosquitto"),
                probe: Probe::Mqtt,
                manual: true,
                depends_on: &[],
            },
            Self::Valkey => Row {
                unit: Unit::Compose("valkey"),
                probe: Probe::Valkey,
                manual: true,
                depends_on: &[],
            },
            Self::Zigbee => Row {
                unit: Unit::Compose("zigbee2mqtt"),
                probe: Probe::CoreFlag("zigbee"),
                manual: true,
                depends_on: &[Self::MqttBroker, Self::Core],
            },
            Self::Matter => Row {
                unit: Unit::Compose("nemu-matter"),
                probe: Probe::CoreFlag("matter"),
                manual: true,
                depends_on: &[Self::MqttBroker, Self::Core],
            },
            Self::Updater => Row {
                unit: Unit::Systemd("nemu-updater.service"),
                probe: Probe::Socket {
                    path: updater::SOCKET_PATH,
                    request: "{\"op\":\"maintenance\"}\n",
                },
                manual: true,
                depends_on: &[],
            },
            Self::LogReader => Row {
                unit: Unit::Systemd("nemu-logs.service"),
                probe: Probe::Socket {
                    path: "run/logs.sock",
                    request: "\n",
                },
                manual: true,
                depends_on: &[],
            },
            Self::Archiver => Row {
                unit: Unit::Systemd("nemu-archiver.service"),
                probe: Probe::Socket {
                    path: "run/archiver.sock",
                    request: "{\"op\":\"ping\"}\n",
                },
                manual: true,
                depends_on: &[],
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::{Service, Unit};

    fn repository(path: &str) -> String {
        std::fs::read_to_string(format!("{}/../../{path}", env!("CARGO_MANIFEST_DIR"))).unwrap()
    }

    #[test]
    fn covers_every_service_with_a_service_log_but_the_restarter() {
        let logged: Vec<Value> = serde_json::from_str(&repository(
            "packages/protocol/testdata/service-log/logged-services.json",
        ))
        .unwrap();
        let ours: Vec<Value> = Service::ALL
            .iter()
            .map(|service| serde_json::to_value(service).unwrap())
            .collect();

        assert_eq!(
            ours,
            logged
                .into_iter()
                .filter(|name| name != "restarter")
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn restarts_only_containers_the_stack_runs() {
        let stack = repository("infra/prod/docker-compose.yml");
        for service in Service::ALL {
            if let Unit::Compose(name) = service.row().unit {
                assert!(stack.contains(&format!("\n  {name}:\n")), "{name}");
            }
        }
    }
}
