use std::time::Duration;

use chrono::Utc;
use tracing::warn;

use nemu_home::Home;

pub fn spawn(home: Home) {
    tokio::spawn(async move {
        let pool = &home.db;
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        let mut history_cleanup = false;
        let mut updater_told = Ok(());
        loop {
            interval.tick().await;
            let now = Utc::now();
            if let Err(error) = nemu_home::commands::sweep(&home, now).await {
                warn!(%error, "command ledger sweep failed");
            }
            if let Err(error) = nemu_home::relay_requests::sweep(pool, now).await {
                warn!(%error, "relay outcome sweep failed");
            }
            if let Err(error) = nemu_home::audit::sweep(pool, now).await {
                warn!(%error, "audit retention sweep failed");
            }
            if let Err(error) = nemu_home::automations::sweep_runs(&home).await {
                warn!(?error, "automation run retention sweep failed");
            }
            if let Err(error) = nemu_home::diagnostics::prune_before_history(&home, now).await {
                warn!(%error, "diagnostic retention sweep failed");
            }
            match nemu_home::capabilities::sweep_history_budget(&home, now, history_cleanup).await {
                Ok(still_running) => history_cleanup = still_running,
                Err(error) => warn!(%error, "history budget sweep failed"),
            }
            let told = nemu_home::update_window::tell_updater(&home, now).await;
            if let Err(error) = &told
                && told != updater_told
            {
                warn!(%error, "the Updater does not have the Update window yet");
            }
            updater_told = told;
        }
    });
}
