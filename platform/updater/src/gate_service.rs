use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::HostBinary;
use crate::install::{ContainerRuntime, HealthView};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GateService {
    Docker,
    Core,
    Postgresql,
    MqttBroker,
    Zigbee,
    Matter,
    Valkey,
    LogReader,
    Archiver,
    Restarter,
    Updater,
}

pub(crate) fn healthy_services(
    view: &HealthView,
    runtime: &dyn ContainerRuntime,
) -> BTreeSet<GateService> {
    let running = runtime.running();
    let runs = |name: &str| {
        running
            .as_ref()
            .is_ok_and(|running| running.iter().any(|service| service == name))
    };
    let core_says = |flag: bool| view.answered && flag;
    [
        (GateService::Docker, running.is_ok()),
        (GateService::Core, view.answered),
        (GateService::Postgresql, core_says(view.postgres_ok)),
        (GateService::MqttBroker, core_says(view.mosquitto_ok)),
        (GateService::Zigbee, core_says(view.zigbee_online)),
        (GateService::Matter, core_says(view.matter_online)),
        (GateService::Valkey, runs("valkey")),
        (GateService::LogReader, view.log_reader_answers),
        (
            GateService::Archiver,
            runtime.host_binary_runs(HostBinary::Archiver),
        ),
        (
            GateService::Restarter,
            runtime.host_binary_runs(HostBinary::Restarter),
        ),
    ]
    .into_iter()
    .filter_map(|(service, healthy)| healthy.then_some(service))
    .collect()
}
