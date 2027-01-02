use std::sync::Arc;
use std::time::Duration;

use nemu_home::Home;
use nemu_home::health_alerts::HealthAlert;
use serde_json::json;
use tokio::task::JoinHandle;
use tracing::warn;

use crate::registration::ControllerSessions;

const CHECK_INTERVAL: Duration = Duration::from_secs(2);
const RETRY_INTERVAL: Duration = Duration::from_secs(30);

pub(crate) fn spawn_health_alerts(
    home: Home,
    site_url: &str,
    sessions: Arc<ControllerSessions>,
) -> JoinHandle<()> {
    let url = format!(
        "{}/controllers/health-alert",
        site_url.trim_end_matches('/')
    );
    Arc::clone(&sessions).spawn_until_retired(async move {
        let mut failing = false;
        loop {
            let alerts = &home.system.alerts;
            let mut wait = CHECK_INTERVAL;
            if let Some(alert) = alerts.unsent() {
                match send(&sessions, &url, alert).await {
                    Ok(()) => {
                        alerts.sent(alert);
                        failing = false;
                    }
                    Err(error) => {
                        if !failing {
                            warn!(%error, %url, "sending a Controller health alert failed; retrying");
                        }
                        failing = true;
                        wait = RETRY_INTERVAL;
                    }
                }
            }
            tokio::time::sleep(wait).await;
        }
    })
}

async fn send(sessions: &ControllerSessions, url: &str, alert: HealthAlert) -> Result<(), String> {
    let response = sessions.post(url, &json!({ "alertType": alert })).await?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!("health-alert failed ({})", response.status()))
    }
}
