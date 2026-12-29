use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, mpsc};

use crate::caller::AuthenticatedClient;
use crate::error::{Error, ErrorKind, Result};
use crate::members::require_owner;
use crate::state::Home;
use crate::system::Service;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoggedService {
    Core,
    Postgresql,
    MqttBroker,
    Valkey,
    Zigbee,
    Matter,
    Updater,
    LogReader,
    Archiver,
    Restarter,
}

impl LoggedService {
    pub fn of(service: Service) -> Option<Self> {
        match service {
            Service::Core => Some(Self::Core),
            Service::Postgresql => Some(Self::Postgresql),
            Service::MqttBroker => Some(Self::MqttBroker),
            Service::Valkey => Some(Self::Valkey),
            Service::Zigbee => Some(Self::Zigbee),
            Service::Matter => Some(Self::Matter),
            Service::Updater => Some(Self::Updater),
            Service::LogReader => Some(Self::LogReader),
            Service::Archiver => Some(Self::Archiver),
            Service::Restarter => Some(Self::Restarter),
            Service::Wifi | Service::RelayLink | Service::ConvexLink => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceLogRequest {
    pub service: Service,
    #[serde(default)]
    pub since: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLogSnapshot {
    pub lines: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug)]
pub struct ServiceLogTail {
    pub snapshot: ServiceLogSnapshot,
    pub lines: mpsc::Receiver<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogReaderFailure {
    Unavailable,
    Unreadable(String),
    NoLog,
}

pub type ServiceLogFuture<'a, T> =
    Pin<Box<dyn Future<Output = std::result::Result<T, LogReaderFailure>> + Send + 'a>>;

pub trait ServiceLogReader: Send + Sync {
    fn snapshot(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogSnapshot>;
    fn tail(
        &self,
        service: LoggedService,
        since: Option<DateTime<Utc>>,
    ) -> ServiceLogFuture<'_, ServiceLogTail>;
    fn answers(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

pub async fn read_service_log(
    home: &Home,
    auth: &AuthenticatedClient,
    request: ServiceLogRequest,
) -> Result<ServiceLogSnapshot> {
    require_owner(auth)?;
    let service = LoggedService::of(request.service).ok_or_else(no_log)?;
    home.service_log
        .snapshot(service, request.since)
        .await
        .map_err(unread)
}

pub const MAX_TAILS: usize = 4;

#[derive(Debug)]
pub struct LiveTail {
    pub snapshot: ServiceLogSnapshot,
    pub lines: mpsc::Receiver<String>,
    _slot: OwnedSemaphorePermit,
}

pub async fn start_service_log_tail(
    home: &Home,
    auth: &AuthenticatedClient,
    request: ServiceLogRequest,
) -> Result<LiveTail> {
    require_owner(auth)?;
    let service = LoggedService::of(request.service).ok_or_else(no_log)?;
    let slot = std::sync::Arc::clone(&home.service_log_tail_slots)
        .try_acquire_owned()
        .map_err(|_| {
            Error::new(
                ErrorKind::TooManyRequests,
                "tail_limit_reached",
                format!(
                    "{MAX_TAILS} Service logs are already live on this Controller. Close one first."
                ),
            )
        })?;
    let tail = home
        .service_log
        .tail(service, request.since)
        .await
        .map_err(unread)?;
    Ok(LiveTail {
        snapshot: tail.snapshot,
        lines: tail.lines,
        _slot: slot,
    })
}

fn unread(failure: LogReaderFailure) -> Error {
    match failure {
        LogReaderFailure::Unavailable => Error::service_unavailable(
            "log_reader_unavailable",
            "The Log reader is not answering, so Service logs can't be read.",
        ),
        LogReaderFailure::Unreadable(message) => Error::service_unavailable(
            "service_log_unreadable",
            format!("The Log reader couldn't read this Service log: {message}"),
        ),
        LogReaderFailure::NoLog => no_log(),
    }
}

fn no_log() -> Error {
    Error::not_found("no_service_log", "This service has no Service log.")
}

#[cfg(test)]
mod logged_service_names {
    use super::LoggedService;
    use crate::system::Service;

    fn every() -> Vec<LoggedService> {
        use LoggedService::*;
        let every = vec![
            Core, Postgresql, MqttBroker, Valkey, Zigbee, Matter, Updater, LogReader, Archiver,
            Restarter,
        ];
        for service in &every {
            match service {
                Core | Postgresql | MqttBroker | Valkey | Zigbee | Matter | Updater | LogReader
                | Archiver | Restarter => {}
            }
        }
        every
    }

    #[test]
    fn names_the_services_the_log_reader_and_the_protocol_name() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/service-log/logged-services.json"
        );
        let text = std::fs::read_to_string(path).expect("logged services are checked in");
        let names: Vec<serde_json::Value> =
            serde_json::from_str(&text).expect("a JSON list of names");

        let ours: Vec<serde_json::Value> = every()
            .into_iter()
            .map(|service| serde_json::to_value(service).expect("a name"))
            .collect();
        assert_eq!(ours, names);
        for name in names {
            let service: Service = serde_json::from_value(name.clone()).expect("a Service");
            let logged = LoggedService::of(service).expect("a logged Service");
            assert_eq!(serde_json::to_value(logged).expect("a name"), name);
        }
    }
}
