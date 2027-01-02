use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use nemu_system::{FilesystemUsage, Memory};

use super::{Condition, Signal};
use crate::devices::Protocol;
use crate::restarter_control::{self, RestartOutcome, RestartTrigger, ServiceRestarts};
use crate::state::Home;
use crate::system::{
    CPU_BUSY_PERCENT, DISK_WARNING_PERCENT, MEMORY_WARNING_PERCENT, Service, ServiceReport,
    ServiceStatus, Severity, TEMPERATURE_WARNING_CELSIUS, disk_level, memory_level, share_level,
    temperature_level,
};
use crate::updater_control::{self, ZigbeeCoordinator};

const TEMPERATURE_HYSTERESIS_CELSIUS: f64 = 5.0;
const CPU_HYSTERESIS_PERCENT: f64 = 5.0;
const SHARE_HYSTERESIS_PERCENT: u64 = 3;

const FIRST_RESTART_WITHIN: Duration = Duration::minutes(7);
const NEXT_RESTART_WITHIN: Duration = Duration::minutes(50);

#[derive(Debug, Clone, Copy)]
pub(crate) struct Vitals {
    pub(crate) cpu: Option<(f64, Severity)>,
    pub(crate) temperature: Option<f64>,
    pub(crate) memory: Option<Memory>,
    pub(crate) disk: Option<FilesystemUsage>,
    pub(crate) disk_floor: u64,
}

impl Vitals {
    fn signals(&self) -> [(Condition, Signal); 4] {
        let cpu = self.cpu.map(|(percent, level)| {
            let clear = percent < CPU_BUSY_PERCENT - CPU_HYSTERESIS_PERCENT;
            metric(level, clear)
        });
        let temperature = self.temperature.map(|celsius| {
            let clear = celsius < TEMPERATURE_WARNING_CELSIUS - TEMPERATURE_HYSTERESIS_CELSIUS;
            metric(temperature_level(celsius), clear)
        });
        let memory = self.memory.map(|memory| {
            metric(
                memory_level(memory.used_bytes, memory.total_bytes),
                is_well_below(
                    memory.used_bytes,
                    memory.total_bytes,
                    MEMORY_WARNING_PERCENT,
                ),
            )
        });
        let disk = self.disk.map(|disk| {
            metric(
                disk_level(disk, self.disk_floor),
                is_well_below(disk.used_bytes, disk.total_bytes, DISK_WARNING_PERCENT),
            )
        });
        [
            (Condition::Cpu, cpu),
            (Condition::CpuTemperature, temperature),
            (Condition::Memory, memory),
            (Condition::Disk, disk),
        ]
        .map(|(condition, signal)| (condition, signal.unwrap_or(Signal::Unsettled)))
    }
}

fn metric(level: Severity, clear: bool) -> Signal {
    match level {
        Severity::Critical => Signal::Critical,
        Severity::Warning => Signal::Warning,
        Severity::Ok if clear => Signal::Clear,
        Severity::Ok => Signal::Unsettled,
    }
}

fn is_well_below(part: u64, whole: u64, warning: u64) -> bool {
    let threshold = warning - SHARE_HYSTERESIS_PERCENT;
    share_level(part, whole, threshold, threshold) == Severity::Ok
}

#[derive(Debug, Default)]
struct Surroundings {
    restarts: HashMap<Service, ServiceRestarts>,
    paused: Vec<Service>,
    zigbee_unused: bool,
}

pub(crate) async fn read_signals(
    home: &Home,
    vitals: Vitals,
    services: &[ServiceReport],
    now: DateTime<Utc>,
) -> HashMap<Condition, Signal> {
    let surroundings = Surroundings::read(home, services).await;
    vitals
        .signals()
        .into_iter()
        .chain(service_signals(services, &surroundings, now))
        .collect()
}

impl Surroundings {
    async fn read(home: &Home, services: &[ServiceReport]) -> Self {
        let status = |service| status_of(services, service);
        let any_down = services
            .iter()
            .any(|report| report.status == ServiceStatus::Down);
        let restarts = if any_down && status(Service::Restarter) == Some(ServiceStatus::Up) {
            restarter_control::service_restarts(&home.restarter).await
        } else {
            HashMap::new()
        };
        Self {
            restarts,
            paused: [
                (Protocol::Zigbee, Service::Zigbee),
                (Protocol::Matter, Service::Matter),
            ]
            .into_iter()
            .filter(|(protocol, _)| home.backup_activity.paused(*protocol))
            .map(|(_, service)| service)
            .collect(),
            zigbee_unused: status(Service::Zigbee) == Some(ServiceStatus::Down)
                && has_no_zigbee(home).await,
        }
    }
}

async fn has_no_zigbee(home: &Home) -> bool {
    let any_device = home
        .registry
        .list()
        .await
        .iter()
        .any(|device| device.protocol == Protocol::Zigbee.as_str());
    !any_device
        && updater_control::check_zigbee_coordinator(&home.updater).await
            == Some(ZigbeeCoordinator::NotFound)
}

fn status_of(services: &[ServiceReport], service: Service) -> Option<ServiceStatus> {
    services
        .iter()
        .find(|report| report.service == service)
        .map(|report| report.status)
}

fn service_signals(
    services: &[ServiceReport],
    surroundings: &Surroundings,
    now: DateTime<Utc>,
) -> impl Iterator<Item = (Condition, Signal)> {
    let broker_up = status_of(services, Service::MqttBroker) == Some(ServiceStatus::Up);
    let restarter_up = status_of(services, Service::Restarter) == Some(ServiceStatus::Up);
    services
        .iter()
        .filter(|report| !matches!(report.service, Service::RelayLink | Service::ConvexLink))
        .map(move |report| {
            let service = report.service;
            let is_adapter = matches!(service, Service::Zigbee | Service::Matter | Service::Wifi);
            let excused = (is_adapter && !broker_up)
                || surroundings.paused.contains(&service)
                || (service == Service::Zigbee && surroundings.zigbee_unused);
            let signal = match report.status {
                ServiceStatus::Up => Signal::Clear,
                ServiceStatus::Degraded => Signal::Warning,
                ServiceStatus::Down if excused => Signal::Unsettled,
                ServiceStatus::Down => down_signal(
                    report,
                    surroundings.restarts.get(&service),
                    restarter_up,
                    now,
                ),
            };
            (Condition::Service(service), signal)
        })
}

fn down_signal(
    report: &ServiceReport,
    restarts: Option<&ServiceRestarts>,
    restarter_up: bool,
    now: DateTime<Utc>,
) -> Signal {
    if restarts.is_some_and(|restarts| restarts.gave_up) {
        return Signal::RestarterGaveUp;
    }
    let first_restart_is_due = restarter_up
        && report.service.restarts_by_itself()
        && now - report.since < FIRST_RESTART_WITHIN;
    let next_restart_is_due = restarts.is_some_and(|ServiceRestarts { latest, .. }| {
        latest.outcome == RestartOutcome::Running
            || (latest.trigger == RestartTrigger::Automatic
                && latest.started_at >= report.since
                && now - latest.started_at < NEXT_RESTART_WITHIN)
    });
    if first_restart_is_due || next_restart_is_due {
        Signal::BeingRestarted
    } else {
        Signal::Critical
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restarter_control::LatestRestart;

    const GIB: u64 = 1024 * 1024 * 1024;

    fn vitals(celsius: f64, memory_percent: u64, disk_percent: u64, cpu: f64) -> Vitals {
        let level = if cpu > CPU_BUSY_PERCENT {
            Severity::Warning
        } else {
            Severity::Ok
        };
        Vitals {
            cpu: Some((cpu, level)),
            temperature: Some(celsius),
            memory: Some(Memory {
                used_bytes: memory_percent * GIB,
                total_bytes: 100 * GIB,
            }),
            disk: Some(FilesystemUsage {
                total_bytes: 100 * GIB,
                used_bytes: disk_percent * GIB,
                free_bytes: (100 - disk_percent) * GIB,
            }),
            disk_floor: GIB,
        }
    }

    #[test]
    fn a_metric_is_clear_only_below_its_warning_threshold_by_the_hysteresis() {
        for (vitals, signal) in [
            (vitals(64.9, 81, 81, 84.9), Signal::Clear),
            (vitals(65.0, 82, 82, 85.0), Signal::Unsettled),
            (vitals(69.9, 84, 84, 90.0), Signal::Unsettled),
            (vitals(70.0, 85, 85, 90.1), Signal::Warning),
        ] {
            assert_eq!(vitals.signals().map(|(_, signal)| signal), [signal; 4]);
        }
        let critical = vitals(80.0, 95, 95, 100.0).signals();
        assert_eq!(critical[1].1, Signal::Critical);
        assert_eq!(critical[2].1, Signal::Critical);
        assert_eq!(critical[3].1, Signal::Critical);
    }

    #[test]
    fn a_metric_core_cannot_read_is_neither_a_breach_nor_clear() {
        let unread = Vitals {
            cpu: None,
            temperature: None,
            memory: None,
            disk: None,
            disk_floor: 0,
        };
        assert_eq!(
            unread.signals().map(|(_, signal)| signal),
            [Signal::Unsettled; 4]
        );
    }

    fn report(service: Service, status: ServiceStatus, down_for: Duration) -> ServiceReport {
        ServiceReport::new(service, status, now() - down_for)
    }

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000, 0).unwrap()
    }

    fn signal_of(
        service: Service,
        reports: &[ServiceReport],
        surroundings: &Surroundings,
    ) -> Signal {
        service_signals(reports, surroundings, now())
            .find(|(condition, _)| *condition == Condition::Service(service))
            .map(|(_, signal)| signal)
            .unwrap()
    }

    fn zigbee_down(down_for: Duration, surroundings: &Surroundings) -> Signal {
        signal_of(
            Service::Zigbee,
            &[
                report(Service::MqttBroker, ServiceStatus::Up, Duration::zero()),
                report(Service::Restarter, ServiceStatus::Up, Duration::zero()),
                report(Service::Zigbee, ServiceStatus::Down, down_for),
            ],
            surroundings,
        )
    }

    fn restarted(
        trigger: RestartTrigger,
        outcome: RestartOutcome,
        ago: Duration,
        gave_up: bool,
    ) -> Surroundings {
        Surroundings {
            restarts: HashMap::from([(
                Service::Zigbee,
                ServiceRestarts {
                    latest: LatestRestart {
                        trigger,
                        started_at: now() - ago,
                        outcome,
                        finished_at: None,
                    },
                    gave_up,
                },
            )]),
            ..Surroundings::default()
        }
    }

    #[test]
    fn a_hung_service_is_the_restarters_until_it_gives_up() {
        let minutes = Duration::minutes;
        let automatic = |ago, gave_up| {
            restarted(
                RestartTrigger::Automatic,
                RestartOutcome::Failed,
                ago,
                gave_up,
            )
        };
        let nothing = Surroundings::default();

        assert_eq!(zigbee_down(minutes(6), &nothing), Signal::BeingRestarted);
        assert_eq!(
            zigbee_down(minutes(20), &automatic(minutes(15), false)),
            Signal::BeingRestarted
        );
        assert_eq!(
            zigbee_down(minutes(65), &automatic(minutes(45), false)),
            Signal::BeingRestarted
        );
        assert_eq!(
            zigbee_down(minutes(70), &automatic(minutes(3), true)),
            Signal::RestarterGaveUp
        );
    }

    #[test]
    fn a_service_the_restarter_leaves_alone_is_critical() {
        let minutes = Duration::minutes;
        assert_eq!(
            zigbee_down(minutes(7), &Surroundings::default()),
            Signal::Critical
        );
        let in_an_earlier_outage = restarted(
            RestartTrigger::Automatic,
            RestartOutcome::Worked,
            minutes(30),
            false,
        );
        assert_eq!(
            zigbee_down(minutes(10), &in_an_earlier_outage),
            Signal::Critical
        );
        let stopped_answering = restarted(
            RestartTrigger::Automatic,
            RestartOutcome::Failed,
            minutes(50),
            false,
        );
        assert_eq!(
            zigbee_down(minutes(55), &stopped_answering),
            Signal::Critical
        );
        for service in [Service::Restarter, Service::Wifi] {
            let reports = [
                report(Service::MqttBroker, ServiceStatus::Up, Duration::zero()),
                report(service, ServiceStatus::Down, minutes(1)),
            ];
            assert_eq!(
                signal_of(service, &reports, &Surroundings::default()),
                Signal::Critical
            );
        }
    }

    #[test]
    fn a_restart_an_owner_asked_for_is_waited_for() {
        let asked = restarted(
            RestartTrigger::Owner,
            RestartOutcome::Running,
            Duration::minutes(1),
            false,
        );
        assert_eq!(
            zigbee_down(Duration::minutes(30), &asked),
            Signal::BeingRestarted
        );
    }

    #[test]
    fn an_adapter_is_not_blamed_for_the_broker_a_backup_or_a_missing_radio() {
        let hours = Duration::hours(1);
        let behind_the_broker = [
            report(Service::MqttBroker, ServiceStatus::Down, hours),
            report(Service::Zigbee, ServiceStatus::Down, hours),
        ];
        let nothing = Surroundings::default();
        assert_eq!(
            signal_of(Service::Zigbee, &behind_the_broker, &nothing),
            Signal::Unsettled
        );
        assert_eq!(
            signal_of(Service::MqttBroker, &behind_the_broker, &nothing),
            Signal::Critical
        );
        for excused in [
            Surroundings {
                paused: vec![Service::Zigbee],
                ..Surroundings::default()
            },
            Surroundings {
                zigbee_unused: true,
                ..Surroundings::default()
            },
        ] {
            assert_eq!(zigbee_down(hours, &excused), Signal::Unsettled);
        }
    }

    #[test]
    fn the_links_to_the_cloud_never_alert() {
        let reports = [
            report(Service::RelayLink, ServiceStatus::Down, Duration::hours(1)),
            report(Service::ConvexLink, ServiceStatus::Down, Duration::hours(1)),
        ];
        assert_eq!(
            service_signals(&reports, &Surroundings::default(), now()).count(),
            0
        );
    }
}
