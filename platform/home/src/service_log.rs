//! Reading Service logs through the host Log reader (ADR-0042). The
//! [`ServiceLogReader`] trait is how the domain reaches it; `nemu` (core)
//! implements it over the Log reader's Unix socket. Lines arrive already
//! redacted, and nothing here stores them.
//!
//! A snapshot works over LAN and Relay. A tail works only over LAN, and at
//! most [`MAX_TAILS`] run at once on a Controller.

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

/// A [`Service`] that runs as a process, so it has a Service log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoggedService {
    Core,
    Postgresql,
    MqttBroker,
    Zigbee,
    Matter,
    Updater,
    LogReader,
    Archiver,
}

impl LoggedService {
    /// `None` for a service that isn't a process: the Relay link, the
    /// Convex link and Wi-Fi.
    pub fn of(service: Service) -> Option<Self> {
        match service {
            Service::Core => Some(Self::Core),
            Service::Postgresql => Some(Self::Postgresql),
            Service::MqttBroker => Some(Self::MqttBroker),
            Service::Zigbee => Some(Self::Zigbee),
            Service::Matter => Some(Self::Matter),
            Service::Updater => Some(Self::Updater),
            Service::LogReader => Some(Self::LogReader),
            Service::Archiver => Some(Self::Archiver),
            Service::Wifi | Service::RelayLink | Service::ConvexLink => None,
        }
    }
}

/// Which Service log to read, and from when.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceLogRequest {
    pub service: Service,
    #[serde(default)]
    pub since: Option<DateTime<Utc>>,
}

/// The most recent lines of a Service log, oldest first, redacted by the
/// Log reader. `truncated` is set when its line or size cap left out older
/// lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLogSnapshot {
    pub lines: Vec<String>,
    pub truncated: bool,
}

/// The most recent lines of a Service log, then each line appended to it.
/// `lines` closes when the log ends; dropping it ends the tail.
#[derive(Debug)]
pub struct ServiceLogTail {
    pub snapshot: ServiceLogSnapshot,
    pub lines: mpsc::Receiver<String>,
}

/// Why the Log reader gave no lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogReaderFailure {
    /// Its socket is missing or didn't answer.
    Unavailable,
    /// It answered, but Docker or journald couldn't read the log.
    Unreadable(String),
    /// It has no Service log for the service.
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
    /// Whether the Log reader's socket answers, for Controller health.
    fn answers(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

/// A Service log snapshot for an active Owner, over LAN and Relay alike.
/// A Member is refused. Writes no Audit record.
pub async fn read_service_log(
    home: &Home,
    auth: &AuthenticatedClient,
    request: ServiceLogRequest,
) -> Result<ServiceLogSnapshot> {
    require_owner(home, auth).await?;
    let service = LoggedService::of(request.service).ok_or_else(no_log)?;
    home.service_log
        .snapshot(service, request.since)
        .await
        .map_err(unread)
}

/// At most this many Service log tails run at once on a Controller.
pub const MAX_TAILS: usize = 4;

/// A Service log tail an Owner started. It holds one of the Controller's
/// [`MAX_TAILS`] slots until it is dropped.
#[derive(Debug)]
pub struct LiveTail {
    pub snapshot: ServiceLogSnapshot,
    pub lines: mpsc::Receiver<String>,
    _slot: OwnedSemaphorePermit,
}

/// Starts a tail for an active Owner. Only the LAN WebSocket calls this.
/// A Member is refused, and so is a tail past [`MAX_TAILS`].
pub async fn start_service_log_tail(
    home: &Home,
    auth: &AuthenticatedClient,
    request: ServiceLogRequest,
) -> Result<LiveTail> {
    require_owner(home, auth).await?;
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

    /// Every variant. The match makes a new one fail to compile until it is
    /// listed here, and then fail the test until the shared file names it.
    fn every() -> Vec<LoggedService> {
        use LoggedService::*;
        let every = vec![
            Core, Postgresql, MqttBroker, Zigbee, Matter, Updater, LogReader, Archiver,
        ];
        for service in &every {
            match service {
                Core | Postgresql | MqttBroker | Zigbee | Matter | Updater | LogReader
                | Archiver => {}
            }
        }
        every
    }

    /// The Log reader's `Service` and the protocol's `loggedServiceSchema`
    /// read the same file.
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
