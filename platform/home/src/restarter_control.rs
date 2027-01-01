use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use diesel::Connection;
use serde::{Deserialize, Serialize};

use crate::audit::{self, AuditKind, AuditWrite};
use crate::cache::CacheKey;
use crate::caller::AuthenticatedClient;
use crate::error::{Error, ErrorKind, Result};
use crate::members::require_owner;
use crate::shared_ping::SharedPing;
use crate::state::Home;
use crate::system::{self, Service};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RestartTrigger {
    Owner,
    Automatic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RestartOutcome {
    Running,
    Worked,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestRestart {
    pub trigger: RestartTrigger,
    pub started_at: DateTime<Utc>,
    pub outcome: RestartOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceRestarts {
    pub latest: LatestRestart,
    pub gave_up: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartAccepted {
    Started,
    Joined,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartRefusal {
    Unavailable,
    UpdateRunning,
    OsUpdateRunning,
    BackupRunning,
    RestoreRunning,
    InMaintenance,
    RestartRunning,
    Failed(String),
}

impl From<RestartRefusal> for Error {
    fn from(refusal: RestartRefusal) -> Self {
        let conflict = Error::conflict;
        match refusal {
            RestartRefusal::Unavailable => restarter_unavailable(),
            RestartRefusal::UpdateRunning => conflict(
                "update_running",
                "An Update is running. Try again after it.",
            ),
            RestartRefusal::OsUpdateRunning => conflict(
                "os_update_running",
                "An OS update is running. Try again after it.",
            ),
            RestartRefusal::BackupRunning => conflict(
                "backup_running",
                "A Home backup is running. Try again after it.",
            ),
            RestartRefusal::RestoreRunning => conflict(
                "restore_running",
                "A Home restore is running. Try again after it.",
            ),
            RestartRefusal::InMaintenance => {
                conflict("maintenance", "The Home is in Maintenance mode.")
            }
            RestartRefusal::RestartRunning => conflict(
                "restart_running",
                "Another service is being restarted. Try again after it.",
            ),
            RestartRefusal::Failed(message) => Error::new(
                ErrorKind::Internal,
                "restart_failed",
                format!("The Restarter couldn't start the restart: {message}"),
            ),
        }
    }
}

fn restarter_unavailable() -> Error {
    Error::service_unavailable("restarter_unavailable", "The Restarter isn't available.")
}

pub trait RestarterControl: Send + Sync {
    fn answers(&self) -> bool;
    fn restart(&self, service: Service) -> Result<RestartAccepted, RestartRefusal>;
    fn service_restarts(&self) -> HashMap<Service, ServiceRestarts>;
}

#[derive(Debug, Default)]
pub struct MissingRestarter;

impl RestarterControl for MissingRestarter {
    fn answers(&self) -> bool {
        false
    }

    fn restart(&self, _service: Service) -> Result<RestartAccepted, RestartRefusal> {
        Err(RestartRefusal::Unavailable)
    }

    fn service_restarts(&self) -> HashMap<Service, ServiceRestarts> {
        HashMap::new()
    }
}

static PING: SharedPing = SharedPing::new();

pub async fn answers(restarter: &Arc<dyn RestarterControl>) -> bool {
    let restarter = Arc::clone(restarter);
    PING.ask(move || restarter.answers()).await
}

pub(crate) async fn service_restarts(
    restarter: &Arc<dyn RestarterControl>,
) -> HashMap<Service, ServiceRestarts> {
    let restarter = Arc::clone(restarter);
    tokio::task::spawn_blocking(move || restarter.service_restarts())
        .await
        .unwrap_or_default()
}

#[derive(Debug, Serialize)]
pub struct RestartServiceResponse {
    started: bool,
}

pub async fn restart_service(
    home: &Home,
    auth: &AuthenticatedClient,
    name: &str,
) -> Result<RestartServiceResponse> {
    require_owner(auth)?;
    let service = serde_json::from_value::<Service>(name.into())
        .ok()
        .filter(|service| service.restarts_by_hand())
        .ok_or_else(|| {
            Error::bad_request(
                "service_not_restartable",
                "This service can't be restarted from Nemu.",
            )
        })?;
    if !system::is_down(home, service).await {
        return Err(Error::conflict(
            "service_not_down",
            "This service isn't down.",
        ));
    }
    if !answers(&home.restarter).await {
        return Err(restarter_unavailable());
    }
    start_audited(home, auth, service).await?;
    home.cache.forget(CacheKey::system_status()).await;
    Ok(RestartServiceResponse { started: true })
}

enum Unrecorded {
    Joined,
    Refused(RestartRefusal),
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for Unrecorded {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

async fn start_audited(home: &Home, auth: &AuthenticatedClient, service: Service) -> Result<()> {
    let restarter = Arc::clone(&home.restarter);
    let record = AuditWrite {
        kind: AuditKind::ServiceRestart,
        actor_user_id: auth.user_id(),
        summary: "restarted a Controller service".to_string(),
        detail: serde_json::json!({ "service": service }),
    };
    let conn = home
        .db
        .get()
        .await
        .map_err(|error| Error::internal(error.to_string()))?;
    let started = conn
        .interact(move |conn| {
            conn.transaction(|conn| {
                audit::insert_on(conn, &record)?;
                match restarter.restart(service) {
                    Ok(RestartAccepted::Started) => Ok(()),
                    Ok(RestartAccepted::Joined) => Err(Unrecorded::Joined),
                    Err(refusal) => Err(Unrecorded::Refused(refusal)),
                }
            })
        })
        .await
        .map_err(|error| Error::internal(error.to_string()))?;
    match started {
        Ok(()) | Err(Unrecorded::Joined) => Ok(()),
        Err(Unrecorded::Refused(refusal)) => Err(refusal.into()),
        Err(Unrecorded::Database(error)) => Err(Error::internal(error.to_string())),
    }
}
