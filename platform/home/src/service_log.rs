//! Reading Service logs through the host Log reader (ADR-0042). The
//! [`ServiceLogReader`] trait is how the domain reaches it; `nemu` (core)
//! implements it over the Log reader's Unix socket. Lines arrive already
//! redacted, and nothing here stores them.

use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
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
            Service::Wifi | Service::RelayLink | Service::ConvexLink => None,
        }
    }
}

/// Which Service log to read, and from when. A tail starts from the same
/// request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceLogRequest {
    pub service: Service,
    #[serde(default)]
    pub since: Option<DateTime<Utc>>,
}

/// The most recent lines of a Service log, oldest first, redacted by the
/// Log reader. `truncated` is set when its line or size cap left out older
/// lines. A tail starts with one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLogSnapshot {
    pub lines: Vec<String>,
    pub truncated: bool,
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
        .map_err(|failure| match failure {
            LogReaderFailure::Unavailable => Error::service_unavailable(
                "log_reader_unavailable",
                "The Log reader is not answering, so Service logs can't be read.",
            ),
            LogReaderFailure::Unreadable(message) => Error::service_unavailable(
                "service_log_unreadable",
                format!("The Log reader couldn't read this Service log: {message}"),
            ),
            LogReaderFailure::NoLog => no_log(),
        })
}

fn no_log() -> Error {
    Error::not_found("no_service_log", "This service has no Service log.")
}
